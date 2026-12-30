import {
  FOUR_DB_CONFIRMATION_TOKEN,
  THREE_DB_CONFIRMATION_TOKEN,
  FOUR_DB_SLOT_BY_NAME,
  FOUR_DB_SLOTS,
  FOUR_DB_TARGET_NAMES,
  TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY,
  classifyBatchError,
  computeBatchPayloadSha256,
  computeCombinedFingerprint,
  deriveGenerationSuffix,
  type BatchUploadResponse,
  type CleanupGenerationResponse,
  type EncodedSqlValue,
  type FourDbLogicalName,
  type GenerationStatusResponse,
  type LocalDbSnapshot,
  type PreflightResponse,
  type PrepareGenerationResponse,
  type PublishGenerationResponse,
  type ReconcileBatchResponse,
  type RollbackGenerationResponse,
  type SchemaCheckResponse,
  type TursoUploadCheckpoint,
  type VerifyResponse,
  type VerifyStagingResponse,
} from "./turso-four-db-upload";

const MAX_TRANSIENT_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1200;

function buildAuthHeaders(getAuthToken?: () => string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const token = typeof window !== "undefined" && getAuthToken ? getAuthToken() : null;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchJsonWithTransientRetry<T>(
  url: string,
  options: RequestInit,
  timeoutMs = 45_000,
  getAuthToken?: () => string | null,
  maxRetries = 8,
): Promise<{ status: number; ok: boolean; data: T | null; error?: string }> {
  let result: { status: number; ok: boolean; data: T | null; error?: string };
  for (let attempt = 0; ; attempt += 1) {
    result = await fetchJsonWithTimeout<T>(url, options, timeoutMs, getAuthToken);
    if (
      result.ok ||
      ![0, 408, 425, 429, 500, 502, 503, 504].includes(result.status) ||
      attempt >= maxRetries ||
      options.signal?.aborted
    ) {
      return result;
    }
    const delayMs = Math.min(15_000, 2_000 * 2 ** attempt);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      const signal = options.signal;
      if (!signal) return;
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(new DOMException("Operação cancelada pelo administrador.", "AbortError"));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  options: RequestInit,
  timeoutMs = 45_000,
  getAuthToken?: () => string | null,
): Promise<{ status: number; ok: boolean; data: T | null; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException("Operação cancelada pelo usuário.", "AbortError");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await fetch(url, {
      ...options,
      credentials: "include",
      headers: {
        ...buildAuthHeaders(getAuthToken),
        ...(options.headers as Record<string, string> | undefined),
      },
      signal: controller.signal,
    });

    let data: T | null = null;
    try {
      data = (await response.json()) as T;
    } catch {
      data = null;
    }

    if (!response.ok) {
      const serverError =
        data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : `HTTP ${response.status}`;
      return { status: response.status, ok: false, data, error: serverError };
    }

    return { status: response.status, ok: true, data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError" && externalSignal?.aborted) {
      throw err;
    }
    const message = err instanceof Error ? err.message : "Falha de conexão com o servidor.";
    return { status: 0, ok: false, data: null, error: message };
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function requestTursoPreflight(
  getAuthToken?: () => string | null,
): Promise<PreflightResponse> {
  const res = await fetchJsonWithTimeout<PreflightResponse>(
    "/api/admin/turso-import/preflight",
    { method: "GET" },
    30_000,
    getAuthToken,
  );
  if (res.data) return res.data;
  return {
    ok: false,
    checkedAt: new Date().toISOString(),
    databases: [],
    blockers: [res.error ?? "Não foi possível consultar o preflight dos quatro bancos."],
  };
}

export async function requestTursoSchemaCheck(
  snapshots: Record<FourDbLogicalName, LocalDbSnapshot>,
  getAuthToken?: () => string | null,
): Promise<SchemaCheckResponse> {
  const res = await fetchJsonWithTransientRetry<SchemaCheckResponse>(
    "/api/admin/turso-import/schema-check",
    {
      method: "POST",
      body: JSON.stringify({ snapshots }),
    },
    45_000,
    getAuthToken,
  );
  const data = res.data as Partial<SchemaCheckResponse> | null;
  if (data && typeof data === "object") {
    const blockers = Array.isArray(data.blockers)
      ? data.blockers.filter((item): item is string => typeof item === "string")
      : [];
    return {
      ok: data.ok === true,
      checkedAt: typeof data.checkedAt === "string" ? data.checkedAt : new Date().toISOString(),
      sourceFingerprintSha256:
        typeof data.sourceFingerprintSha256 === "string" ? data.sourceFingerprintSha256 : "",
      results: Array.isArray(data.results) ? data.results : [],
      blockers:
        blockers.length > 0
          ? blockers
          : data.ok === true
            ? []
            : [res.error ?? `Falha HTTP ${res.status || "desconhecida"} ao validar compatibilidade dos schemas.`],
    };
  }
  return {
    ok: false,
    checkedAt: new Date().toISOString(),
    sourceFingerprintSha256: "",
    results: [],
    blockers: [res.error ?? "Falha ao validar compatibilidade dos schemas."],
  };
}

export async function requestTursoGenerationStatus(
  runId: string,
  getAuthToken?: () => string | null,
): Promise<GenerationStatusResponse> {
  const res = await fetchJsonWithTimeout<GenerationStatusResponse>(
    "/api/admin/turso-import/status",
    {
      method: "POST",
      body: JSON.stringify({ runId }),
    },
    30_000,
    getAuthToken,
  );
  if (res.data) return res.data;
  return {
    ok: false,
    runId,
    databases: [],
  };
}

export async function requestTursoPublishRemainingThree(
  runId: string,
  sourceFingerprintSha256: string,
  expectedCounts: Record<FourDbLogicalName, Record<string, number>>,
  getAuthToken?: () => string | null,
): Promise<PublishGenerationResponse> {
  const res = await fetchJsonWithTimeout<PublishGenerationResponse>(
    "/api/admin/turso-import/publish",
    {
      method: "POST",
      body: JSON.stringify({
        confirmationToken: THREE_DB_CONFIRMATION_TOKEN,
        runId,
        sourceFingerprintSha256,
        publishOnlyRemaining: true,
        expectedCounts,
      }),
    },
    300_000,
    getAuthToken,
  );
  if (res.data) return res.data;
  return {
    ok: false,
    runId,
    published: false,
    rolledBack: false,
    publishedDbs: [],
    rolledBackDbs: [],
    results: [],
    blockers: [res.error ?? "Falha ao publicar os três bancos restantes."],
  };
}

export async function requestTursoRollback(
  runId: string,
  reason: string,
  getAuthToken?: () => string | null,
): Promise<RollbackGenerationResponse> {
  const res = await fetchJsonWithTimeout<RollbackGenerationResponse>(
    "/api/admin/turso-import/rollback",
    {
      method: "POST",
      body: JSON.stringify({
        confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
        runId,
        reason,
      }),
    },
    90_000,
    getAuthToken,
  );
  if (res.data) return res.data;
  return {
    ok: false,
    runId,
    results: [],
    blockers: [res.error ?? "Falha ao executar rollback da geração."],
  };
}

export async function requestTursoCleanup(
  runId: string,
  includeBackups: boolean,
  getAuthToken?: () => string | null,
): Promise<CleanupGenerationResponse> {
  const res = await fetchJsonWithTimeout<CleanupGenerationResponse>(
    "/api/admin/turso-import/cleanup",
    {
      method: "POST",
      body: JSON.stringify({ runId, includeBackups }),
    },
    60_000,
    getAuthToken,
  );
  if (res.data) return res.data;
  return {
    ok: false,
    runId,
    droppedTablesByDb: {
      "hikari-catalog-principal": [],
      "hikari-entities": [],
      "hikari-episodes": [],
      "hikari-public-read": [],
    },
    errors: [res.error ?? "Falha ao limpar tabelas temporárias."],
  };
}

export function loadUploadCheckpoint(): TursoUploadCheckpoint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TursoUploadCheckpoint;
    if (
      parsed?.version !== 2 ||
      parsed.mode !== "generation_staging" ||
      !parsed.runId ||
      !parsed.sourceFingerprintSha256
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveUploadCheckpoint(checkpoint: TursoUploadCheckpoint): void {
  if (typeof window === "undefined") return;
  try {
    checkpoint.updatedAt = new Date().toISOString();
    window.localStorage.setItem(
      TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY,
      JSON.stringify(checkpoint),
    );
  } catch {
    // Storage quota errors must never corrupt server writes.
  }
}

export function clearUploadCheckpoint(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY);
  } catch {
    // Ignore storage removal failures.
  }
}

function generateRunId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `turso_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `turso_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface BatchReaderAdapter {
  prepareTable: (db: FourDbLogicalName, table: string) => Promise<{ columns: string[]; totalRows: number }>;
  readNextBatch: (
    db: FourDbLogicalName,
    table: string,
    batchIndex: number,
  ) => Promise<{
    columns: string[];
    rows: EncodedSqlValue[][];
    done: boolean;
    processedRows: number;
    totalRows: number;
  }>;
}

export interface UploadPhaseProgress {
  phase:
    | "schema-check"
    | "preparing-staging"
    | "reconciling-remote"
    | "staging-upload"
    | "reconciling"
    | "verifying-staging"
    | "publishing"
    | "verifying"
    | "cleaning-staging"
    | "verified"
    | "rolled-back"
    | "paused"
    | "error";
  activeDb: FourDbLogicalName | null;
  activeTable: string | null;
  activeBatchIndex: number;
  totalRowsAllDbs: number;
  uploadedRowsAllDbs: number;
  rowsByDb: Record<FourDbLogicalName, { done: number; total: number }>;
  preparedDbs: FourDbLogicalName[];
  completedTables: string[];
  publishedDbs: FourDbLogicalName[];
  message: string;
  logEntry?: string;
}

export interface RunFourDbUploadOptions {
  snapshots: Record<FourDbLogicalName, LocalDbSnapshot>;
  reader: BatchReaderAdapter;
  resumeCheckpoint?: TursoUploadCheckpoint | null;
  signal?: AbortSignal;
  getAuthToken?: () => string | null;
  onProgress: (progress: UploadPhaseProgress) => void;
  onCheckpointUpdate: (checkpoint: TursoUploadCheckpoint) => void;
}

export interface RunFourDbUploadResult {
  ok: boolean;
  verified: boolean;
  checkpoint: TursoUploadCheckpoint;
  stagingVerifyResponse?: VerifyStagingResponse;
  publishResponse?: PublishGenerationResponse;
  verifyResponse?: VerifyResponse;
  error?: string;
}

function computeTotals(snapshots: Record<FourDbLogicalName, LocalDbSnapshot>): {
  rowsByDb: Record<FourDbLogicalName, { done: number; total: number }>;
  totalRowsAllDbs: number;
} {
  const rowsByDb = {} as Record<FourDbLogicalName, { done: number; total: number }>;
  let totalRowsAllDbs = 0;

  for (const slot of FOUR_DB_SLOTS) {
    let total = 0;
    for (const table of slot.insertOrder) {
      total += snapshots[slot.db].rowCounts[table] ?? 0;
    }
    rowsByDb[slot.db] = { done: 0, total };
    totalRowsAllDbs += total;
  }

  return { rowsByDb, totalRowsAllDbs };
}

function applyConfirmedCountsToProgress(
  checkpoint: TursoUploadCheckpoint,
  rowsByDb: Record<FourDbLogicalName, { done: number; total: number }>,
): number {
  let grandTotal = 0;
  for (const db of FOUR_DB_TARGET_NAMES) {
    let dbDone = 0;
    for (const table of FOUR_DB_SLOT_BY_NAME[db].insertOrder) {
      dbDone += checkpoint.confirmedRowsByTable[`${db}:${table}`] ?? 0;
    }
    rowsByDb[db].done = Math.min(dbDone, rowsByDb[db].total);
    grandTotal += rowsByDb[db].done;
  }
  return grandTotal;
}

/**
 * Safe, resumable, generation-staged upload workflow:
 *   1. Read-only schema check across all 4 DBs
 *   2. Prepare isolated _hks_<gen>_* staging tables (zero live row mutation)
 *   3. On resume, reconcile progress against durable server-side batch receipts
 *   4. Upload controlled parameterized batches with payload SHA-256 into staging
 *   5. Verify ALL 4 staging DBs + intra/cross-DB FKs + live episode_sources safety
 *   6. Snapshot live DBs to _hkb_<gen>_* and atomically publish per DB (public-read LAST)
 *   7. Verify real live row counts, schema, indexes, 6 triggers, and FTS5 integrity
 *   8. Clean up temporary staging tables (keeping pre-publish backups until Admin clears them)
 */
export async function runFourDbUploadWorkflow(
  options: RunFourDbUploadOptions,
): Promise<RunFourDbUploadResult> {
  const { snapshots, reader, signal, getAuthToken, onProgress, onCheckpointUpdate } = options;

  const fileHashes: Record<FourDbLogicalName, string> = {
    "hikari-catalog-principal": snapshots["hikari-catalog-principal"].sha256,
    "hikari-entities": snapshots["hikari-entities"].sha256,
    "hikari-episodes": snapshots["hikari-episodes"].sha256,
    "hikari-public-read": snapshots["hikari-public-read"].sha256,
  };
  const fileSizes: Record<FourDbLogicalName, number> = {
    "hikari-catalog-principal": snapshots["hikari-catalog-principal"].fileSizeBytes,
    "hikari-entities": snapshots["hikari-entities"].fileSizeBytes,
    "hikari-episodes": snapshots["hikari-episodes"].fileSizeBytes,
    "hikari-public-read": snapshots["hikari-public-read"].fileSizeBytes,
  };

  const compositeFingerprint = await computeCombinedFingerprint(fileHashes);
  const { rowsByDb, totalRowsAllDbs } = computeTotals(snapshots);

  const canResume = Boolean(
    options.resumeCheckpoint &&
      options.resumeCheckpoint.version === 2 &&
      options.resumeCheckpoint.sourceFingerprintSha256 === compositeFingerprint &&
      options.resumeCheckpoint.state !== "verified" &&
      options.resumeCheckpoint.state !== "rolled_back",
  );

  const runId = canResume ? options.resumeCheckpoint!.runId : generateRunId();
  const genSuffix = await deriveGenerationSuffix(runId);

  const checkpoint: TursoUploadCheckpoint = canResume
    ? {
        ...options.resumeCheckpoint!,
        genSuffix,
        preparedDbs: [...options.resumeCheckpoint!.preparedDbs],
        completedTables: [...options.resumeCheckpoint!.completedTables],
        publishedDbs: [...options.resumeCheckpoint!.publishedDbs],
        lastConfirmedBatchByTable: { ...options.resumeCheckpoint!.lastConfirmedBatchByTable },
        confirmedRowsByTable: { ...options.resumeCheckpoint!.confirmedRowsByTable },
        state: "staging",
        lastError: null,
        updatedAt: new Date().toISOString(),
      }
    : {
        version: 2,
        mode: "generation_staging",
        runId,
        genSuffix,
        sourceFingerprintSha256: compositeFingerprint,
        fileHashes,
        fileSizes,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        state: "staging",
        preparedDbs: [],
        completedTables: [],
        lastConfirmedBatchByTable: {},
        confirmedRowsByTable: {},
        stagingVerified: false,
        publishedDbs: [],
        fts5Rebuilt: false,
        verified: false,
        pendingBatch: null,
        lastError: null,
      };

  const persistCheckpoint = () => {
    saveUploadCheckpoint(checkpoint);
    onCheckpointUpdate({ ...checkpoint });
  };

  const emitProgress = (
    phase: UploadPhaseProgress["phase"],
    activeDb: FourDbLogicalName | null,
    activeTable: string | null,
    activeBatchIndex: number,
    message: string,
    logEntry?: string,
  ) => {
    const uploadedRowsAllDbs = applyConfirmedCountsToProgress(checkpoint, rowsByDb);
    onProgress({
      phase,
      activeDb,
      activeTable,
      activeBatchIndex,
      totalRowsAllDbs,
      uploadedRowsAllDbs,
      rowsByDb: {
        "hikari-catalog-principal": { ...rowsByDb["hikari-catalog-principal"] },
        "hikari-entities": { ...rowsByDb["hikari-entities"] },
        "hikari-episodes": { ...rowsByDb["hikari-episodes"] },
        "hikari-public-read": { ...rowsByDb["hikari-public-read"] },
      },
      preparedDbs: [...checkpoint.preparedDbs],
      completedTables: [...checkpoint.completedTables],
      publishedDbs: [...checkpoint.publishedDbs],
      message,
      logEntry,
    });
  };

  const expectedCounts = {
    "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
    "hikari-entities": snapshots["hikari-entities"].rowCounts,
    "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
    "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
  };

  persistCheckpoint();

  try {
    // 1. Validate schema parity across all 4 DBs (read-only)
    emitProgress(
      "schema-check",
      null,
      null,
      0,
      "Validando compatibilidade dos quatro schemas no Turso (somente leitura)...",
      "Conferindo schemas dos 4 bancos remotos antes de preparar staging.",
    );
    const schemaCheck = await requestTursoSchemaCheck(snapshots, getAuthToken);
    if (!schemaCheck.ok) {
      checkpoint.state = "paused_error";
      checkpoint.lastError = (Array.isArray(schemaCheck.blockers) ? schemaCheck.blockers : [])
        .join(" | ") || "Schema check indisponível; staging pausado sem alterar produção.";
      persistCheckpoint();
      emitProgress("error", null, null, 0, checkpoint.lastError, `Bloqueado: ${checkpoint.lastError}`);
      return { ok: false, verified: false, checkpoint, error: checkpoint.lastError };
    }

    // 2. Prepare isolated generation staging tables (zero live rows modified)
    emitProgress(
      "preparing-staging",
      null,
      null,
      0,
      `Preparando tabelas isoladas de staging (geração ${genSuffix}) nos quatro bancos...`,
      `Preparando geração ${runId} (${genSuffix}) sem tocar nos dados em produção.`,
    );
    const prepared = new Set<FourDbLogicalName>(checkpoint.preparedDbs);
    for (const db of FOUR_DB_TARGET_NAMES) {
      if (prepared.has(db)) continue;
      emitProgress(
        "preparing-staging",
        db,
        null,
        0,
        `Preparando staging de ${db} em uma execução isolada...`,
        `Preparando ${db} separadamente para respeitar o limite de subrequisições do Cloudflare.`,
      );
      const prepRes = await fetchJsonWithTransientRetry<PrepareGenerationResponse>(
        "/api/admin/turso-import/prepare",
        {
          method: "POST",
          signal,
          body: JSON.stringify({
            confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
            runId: checkpoint.runId,
            sourceFingerprintSha256: compositeFingerprint,
            db,
            snapshots,
          }),
        },
        60_000,
        getAuthToken,
      );
      if (!prepRes.ok || !prepRes.data?.ok) {
        const prepBlockers = Array.isArray(prepRes.data?.blockers)
          ? prepRes.data.blockers.filter((item): item is string => typeof item === "string")
          : [];
        const msg =
          prepBlockers.join(" | ") ||
          prepRes.error ||
          `Falha HTTP ${prepRes.status || "desconhecida"} ao preparar staging em ${db}.`;
        checkpoint.state = "paused_error";
        checkpoint.lastError = msg;
        persistCheckpoint();
        emitProgress("error", db, null, 0, msg, `Erro no preparo de staging em ${db}: ${msg}`);
        return { ok: false, verified: false, checkpoint, error: msg };
      }
      prepared.add(db);
      checkpoint.preparedDbs = [...prepared];
      persistCheckpoint();
    }

    // 3. Reconcile checkpoint with authoritative server-side batch receipts on resume
    const completedTablesSet = new Set<string>(checkpoint.completedTables);
    if (canResume) {
      emitProgress(
        "reconciling-remote",
        null,
        null,
        0,
        "Reconciliando progresso real no Turso antes de retomar lotes...",
        `Consultando recibos remotos da geração ${runId} no Turso.`,
      );
      const remoteStatus = await requestTursoGenerationStatus(checkpoint.runId, getAuthToken);
      if (remoteStatus.ok) {
        const remotePublished: FourDbLogicalName[] = [];
        for (const dbStatus of remoteStatus.databases) {
          if (!dbStatus.exists) {
            // Reset local assumptions if DB has no record of this run
            for (const table of FOUR_DB_SLOT_BY_NAME[dbStatus.db].insertOrder) {
              const key = `${dbStatus.db}:${table}`;
              completedTablesSet.delete(key);
              delete checkpoint.lastConfirmedBatchByTable[key];
              delete checkpoint.confirmedRowsByTable[key];
            }
            continue;
          }
          if (dbStatus.state === "published") {
            remotePublished.push(dbStatus.db);
          }
          for (const table of FOUR_DB_SLOT_BY_NAME[dbStatus.db].insertOrder) {
            const key = `${dbStatus.db}:${table}`;
            const remoteTable = dbStatus.committedBatchesByTable[table];
            const expectedRows = snapshots[dbStatus.db].rowCounts[table] ?? 0;
            if (remoteTable) {
              checkpoint.lastConfirmedBatchByTable[key] = remoteTable.lastConfirmedBatch;
              checkpoint.confirmedRowsByTable[key] = remoteTable.confirmedRows;
              if (remoteTable.confirmedRows >= expectedRows && expectedRows > 0) {
                completedTablesSet.add(key);
              } else {
                completedTablesSet.delete(key);
              }
            } else if (expectedRows > 0) {
              // Server has no committed batches for this table — do NOT trust stale localStorage
              completedTablesSet.delete(key);
              delete checkpoint.lastConfirmedBatchByTable[key];
              delete checkpoint.confirmedRowsByTable[key];
            }
          }
        }
        checkpoint.completedTables = [...completedTablesSet];
        checkpoint.publishedDbs = remotePublished;
        persistCheckpoint();
      }
    }

    const allAlreadyPublished = FOUR_DB_TARGET_NAMES.every((db) =>
      checkpoint.publishedDbs.includes(db),
    );

    // 4. Upload controlled batches into isolated staging tables
    if (!allAlreadyPublished) {
      for (const slot of FOUR_DB_SLOTS) {
        if (checkpoint.publishedDbs.includes(slot.db)) continue;

        for (const table of slot.insertOrder) {
          const tableKey = `${slot.db}:${table}`;
          if (completedTablesSet.has(tableKey)) continue;

          const meta = await reader.prepareTable(slot.db, table);
          if (meta.totalRows === 0) {
            completedTablesSet.add(tableKey);
            checkpoint.completedTables = [...completedTablesSet];
            checkpoint.confirmedRowsByTable[tableKey] = 0;
            persistCheckpoint();
            continue;
          }

          const lastConfirmedBatch = checkpoint.lastConfirmedBatchByTable[tableKey] ?? -1;
          let batchIndex = 0;
          let done = false;

          while (!done) {
            if (signal?.aborted) {
              throw new DOMException("Envio pausado pelo administrador.", "AbortError");
            }

            const batch = await reader.readNextBatch(slot.db, table, batchIndex);
            done = batch.done;

            if (batch.rows.length === 0) break;

            if (batchIndex <= lastConfirmedBatch) {
              batchIndex += 1;
              continue;
            }

            const payloadSha256 = await computeBatchPayloadSha256({
              db: slot.db,
              table,
              batchIndex,
              columns: batch.columns,
              rows: batch.rows,
            });

            const batchPayload = {
              runId: checkpoint.runId,
              db: slot.db,
              table,
              batchIndex,
              payloadSha256,
              columns: batch.columns,
              rows: batch.rows,
            };

            const isPendingReconcileTarget = Boolean(
              checkpoint.pendingBatch &&
                checkpoint.pendingBatch.db === slot.db &&
                checkpoint.pendingBatch.table === table &&
                checkpoint.pendingBatch.batchIndex === batchIndex,
            );

            if (isPendingReconcileTarget) {
              emitProgress(
                "reconciling",
                slot.db,
                table,
                batchIndex,
                `Reconciliando lote pendente #${batchIndex + 1} no staging de ${slot.db}.${table}...`,
                `Reconciliando lote #${batchIndex + 1} (${slot.db}.${table}) antes de reenviar.`,
              );
              const rec = await fetchJsonWithTransientRetry<ReconcileBatchResponse>(
                "/api/admin/turso-import/reconcile",
                {
                  method: "POST",
                  signal,
                  body: JSON.stringify(batchPayload),
                },
                45_000,
                getAuthToken,
              );
              const status = rec.data?.status ?? "unknown";
              if (status === "committed") {
                checkpoint.lastConfirmedBatchByTable[tableKey] = batchIndex;
                checkpoint.confirmedRowsByTable[tableKey] = batch.processedRows;
                checkpoint.pendingBatch = null;
                persistCheckpoint();
                batchIndex += 1;
                continue;
              }
              if (status === "unknown") {
                const msg =
                  rec.data?.reason ??
                  rec.error ??
                  `Estado ambíguo no lote #${batchIndex + 1} de ${slot.db}.${table}.`;
                checkpoint.state = "paused_ambiguous";
                checkpoint.lastError = msg;
                persistCheckpoint();
                emitProgress("paused", slot.db, table, batchIndex, msg, `Pausa segura (ambíguo): ${msg}`);
                return { ok: false, verified: false, checkpoint, error: msg };
              }
            }

            // Write-ahead marker BEFORE HTTP request; cleared only after real commit confirmation
            checkpoint.pendingBatch = { db: slot.db, table, batchIndex, payloadSha256 };
            persistCheckpoint();

            let attempt = 0;
            let batchCommitted = false;

            while (!batchCommitted) {
              emitProgress(
                "staging-upload",
                slot.db,
                table,
                batchIndex,
                `Enviando para staging: ${slot.db}.${table} — lote #${batchIndex + 1} (${batch.processedRows}/${batch.totalRows} linhas)...`,
              );

              const uploadRes = await fetchJsonWithTimeout<BatchUploadResponse>(
                "/api/admin/turso-import/batch",
                {
                  method: "POST",
                  signal,
                  body: JSON.stringify(batchPayload),
                },
                60_000,
                getAuthToken,
              );

              if (uploadRes.ok && uploadRes.data?.ok) {
                checkpoint.lastConfirmedBatchByTable[tableKey] = batchIndex;
                checkpoint.confirmedRowsByTable[tableKey] = batch.processedRows;
                checkpoint.pendingBatch = null;
                persistCheckpoint();
                batchCommitted = true;
                break;
              }

              const errorMsg =
                uploadRes.data?.error ??
                uploadRes.error ??
                `Falha no lote #${batchIndex + 1} de ${slot.db}.${table}.`;
              const classification =
                uploadRes.data?.classification ?? classifyBatchError(errorMsg, uploadRes.status);

              if (classification === "transient" && attempt < MAX_TRANSIENT_RETRIES) {
                attempt += 1;
                const waitMs = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
                emitProgress(
                  "staging-upload",
                  slot.db,
                  table,
                  batchIndex,
                  `Erro temporário (${errorMsg}). Nova tentativa ${attempt}/${MAX_TRANSIENT_RETRIES}...`,
                  `Retry ${attempt}/${MAX_TRANSIENT_RETRIES} em ${slot.db}.${table} lote #${batchIndex + 1}.`,
                );
                await sleep(waitMs);
                continue;
              }

              if (classification === "ambiguous") {
                emitProgress(
                  "reconciling",
                  slot.db,
                  table,
                  batchIndex,
                  `Resultado incerto no lote #${batchIndex + 1} de ${slot.db}.${table}. Reconciliando no Turso...`,
                  `Falha ambígua (${errorMsg}); reconciliando recibo + staging.`,
                );

                const rec = await fetchJsonWithTransientRetry<ReconcileBatchResponse>(
                  "/api/admin/turso-import/reconcile",
                  {
                    method: "POST",
                    signal,
                    body: JSON.stringify(batchPayload),
                  },
                  45_000,
                  getAuthToken,
                );

                const recStatus = rec.data?.status ?? "unknown";
                if (recStatus === "committed") {
                  checkpoint.lastConfirmedBatchByTable[tableKey] = batchIndex;
                  checkpoint.confirmedRowsByTable[tableKey] = batch.processedRows;
                  checkpoint.pendingBatch = null;
                  persistCheckpoint();
                  batchCommitted = true;
                  emitProgress(
                    "staging-upload",
                    slot.db,
                    table,
                    batchIndex,
                    `Lote #${batchIndex + 1} confirmado no staging após reconciliação.`,
                    `Lote #${batchIndex + 1} reconciliado como COMMITTED.`,
                  );
                  break;
                }

                if (recStatus === "not_committed" && attempt < MAX_TRANSIENT_RETRIES) {
                  attempt += 1;
                  await sleep(RETRY_BASE_DELAY_MS * attempt);
                  continue;
                }

                const ambiguousMsg =
                  rec.data?.reason ??
                  `Lote #${batchIndex + 1} em estado desconhecido (${errorMsg}). Dados em produção permanecem intactos.`;
                checkpoint.state = "paused_ambiguous";
                checkpoint.lastError = ambiguousMsg;
                persistCheckpoint();
                emitProgress("paused", slot.db, table, batchIndex, ambiguousMsg, ambiguousMsg);
                return { ok: false, verified: false, checkpoint, error: ambiguousMsg };
              }

              // Permanent error: stop immediately (live DBs are still untouched!)
              checkpoint.state = "paused_error";
              checkpoint.lastError = errorMsg;
              persistCheckpoint();
              emitProgress(
                "error",
                slot.db,
                table,
                batchIndex,
                `${errorMsg} (Dados em produção permanecem intactos.)`,
                `Erro permanente no staging: ${errorMsg}`,
              );
              return { ok: false, verified: false, checkpoint, error: errorMsg };
            }

            batchIndex += 1;
          }

          completedTablesSet.add(tableKey);
          checkpoint.completedTables = [...completedTablesSet];
          checkpoint.confirmedRowsByTable[tableKey] = meta.totalRows;
          persistCheckpoint();
          emitProgress(
            "staging-upload",
            slot.db,
            table,
            batchIndex,
            `Staging de ${slot.db}.${table} concluído (${meta.totalRows} linhas).`,
            `Staging concluído: ${slot.db}.${table} (${meta.totalRows} linhas).`,
          );
        }
      }
    }

    // 5. Verify ALL 4 staged generations + intra/cross-DB FK integrity + live episode_sources protection
    let stagingVerifyResponse: VerifyStagingResponse | undefined;
    if (!allAlreadyPublished) {
      emitProgress(
        "verifying-staging",
        null,
        null,
        0,
        "Validando integridade cruzada entre os 4 bancos em staging (nenhum dado de produção alterado ainda)...",
        "Executando validação cruzada catálogo ↔ entidades ↔ episódios ↔ leitura pública em staging.",
      );
      const vsRes = await fetchJsonWithTimeout<VerifyStagingResponse>(
        "/api/admin/turso-import/verify-staging",
        {
          method: "POST",
          signal,
          body: JSON.stringify({
            runId: checkpoint.runId,
            sourceFingerprintSha256: compositeFingerprint,
            expectedCounts,
          }),
        },
        90_000,
        getAuthToken,
      );
      stagingVerifyResponse = vsRes.data ?? undefined;
      if (!vsRes.ok || !vsRes.data?.ok) {
        const msg =
          vsRes.data?.blockers?.join(" | ") ??
          vsRes.error ??
          "Validação cruzada de staging falhou; publicação bloqueada.";
        checkpoint.state = "paused_error";
        checkpoint.lastError = msg;
        persistCheckpoint();
        emitProgress(
          "error",
          null,
          null,
          0,
          `${msg} (Produção não foi alterada.)`,
          `Publicação bloqueada: ${msg}`,
        );
        return { ok: false, verified: false, checkpoint, stagingVerifyResponse, error: msg };
      }
      checkpoint.stagingVerified = true;
      checkpoint.state = "staged_verified";
      persistCheckpoint();
    }

    // 6. Backup live DBs & publish atomically per DB (hikari-public-read LAST)
    emitProgress(
      "publishing",
      null,
      null,
      0,
      "Criando backups pré-publicação e ativando nova geração por banco (public-read por último)...",
      "Iniciando publicação por geração com backup automático e rollback em caso de falha.",
    );
    const pubRes = await fetchJsonWithTimeout<PublishGenerationResponse>(
      "/api/admin/turso-import/publish",
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
          runId: checkpoint.runId,
          sourceFingerprintSha256: compositeFingerprint,
          expectedCounts,
        }),
      },
      300_000,
      getAuthToken,
    );
    const publishResponse = pubRes.data ?? undefined;
    if (!pubRes.ok || !publishResponse?.published) {
      const msg =
        publishResponse?.blockers?.join(" | ") ??
        pubRes.error ??
        "Falha ao publicar a nova geração.";
      checkpoint.publishedDbs = publishResponse?.publishedDbs ?? [];
      checkpoint.state = publishResponse?.rolledBack ? "rolled_back" : "paused_error";
      checkpoint.lastError = publishResponse?.warning ? `${msg} — ${publishResponse.warning}` : msg;
      persistCheckpoint();
      emitProgress(
        publishResponse?.rolledBack ? "rolled-back" : "error",
        null,
        null,
        0,
        checkpoint.lastError,
        `Publicação falhou: ${checkpoint.lastError}`,
      );
      return {
        ok: false,
        verified: false,
        checkpoint,
        stagingVerifyResponse,
        publishResponse,
        error: checkpoint.lastError,
      };
    }

    checkpoint.publishedDbs = [...publishResponse.publishedDbs];
    checkpoint.fts5Rebuilt = true;
    checkpoint.state = "published";
    persistCheckpoint();

    // 7. Real remote verification across all four live Turso databases
    emitProgress(
      "verifying",
      null,
      null,
      0,
      "Conferindo contagens reais, schema, índices, 6 triggers e FTS5 nos quatro bancos Turso...",
      "Executando verificação real final nos 4 bancos em produção.",
    );
    const verifyRes = await fetchJsonWithTimeout<VerifyResponse>(
      "/api/admin/turso-import/verify",
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          runId: checkpoint.runId,
          expectedCounts,
          expectedFts5Count: snapshots["hikari-catalog-principal"].rowCounts.catalog_anime ?? 0,
          expectedSchemaObjects: {
            "hikari-catalog-principal": snapshots["hikari-catalog-principal"].schemaObjects,
            "hikari-entities": snapshots["hikari-entities"].schemaObjects,
            "hikari-episodes": snapshots["hikari-episodes"].schemaObjects,
            "hikari-public-read": snapshots["hikari-public-read"].schemaObjects,
          },
        }),
      },
      60_000,
      getAuthToken,
    );

    const verifyData = verifyRes.data ?? undefined;
    if (!verifyRes.ok || !verifyData?.verified) {
      const msg =
        verifyData?.blockers?.join(" | ") ??
        verifyRes.error ??
        "Verificação final nos bancos Turso encontrou divergências.";
      checkpoint.state = "paused_error";
      checkpoint.lastError = msg;
      persistCheckpoint();
      emitProgress("error", null, null, 0, msg, `Falha na verificação final: ${msg}`);
      return {
        ok: false,
        verified: false,
        checkpoint,
        stagingVerifyResponse,
        publishResponse,
        verifyResponse: verifyData,
        error: msg,
      };
    }

    // 8. Clean up temporary staging tables (keep pre-publish backups until Admin clears them)
    emitProgress(
      "cleaning-staging",
      null,
      null,
      0,
      "Removendo tabelas temporárias de staging (backups pré-publicação mantidos para rollback)...",
      "Limpando tabelas _hks_ temporárias; snapshots _hkb_ preservados.",
    );
    await requestTursoCleanup(checkpoint.runId, false, getAuthToken);

    checkpoint.state = "verified";
    checkpoint.verified = true;
    checkpoint.lastError = null;
    persistCheckpoint();
    emitProgress(
      "verified",
      null,
      null,
      0,
      "Geração publicada e verificada diretamente nos quatro bancos Turso!",
      "Todos os 4 bancos Turso conferidos com sucesso (contagens, schema, triggers e FTS5).",
    );

    return {
      ok: true,
      verified: true,
      checkpoint,
      stagingVerifyResponse,
      publishResponse,
      verifyResponse: verifyData,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      checkpoint.state = "paused_error";
      checkpoint.lastError = "Envio pausado manualmente pelo administrador.";
      persistCheckpoint();
      emitProgress(
        "paused",
        null,
        null,
        0,
        "Envio pausado. Os dados em produção continuam intactos e os lotes em staging foram salvos.",
        "Envio pausado manualmente.",
      );
      return { ok: false, verified: false, checkpoint, error: checkpoint.lastError };
    }
    const msg = err instanceof Error ? err.message : "Erro inesperado durante o envio.";
    checkpoint.state = "paused_error";
    checkpoint.lastError = msg;
    persistCheckpoint();
    emitProgress("error", null, null, 0, msg, `Erro inesperado: ${msg}`);
    return { ok: false, verified: false, checkpoint, error: msg };
  }
}
