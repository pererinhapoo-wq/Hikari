import {
  FOUR_DB_CONFIRMATION_TOKEN,
  FOUR_DB_SLOT_BY_NAME,
  FOUR_DB_SLOTS,
  FOUR_DB_TARGET_NAMES,
  TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY,
  classifyBatchError,
  computeCombinedFingerprint,
  type BatchUploadResponse,
  type EncodedSqlValue,
  type FourDbLogicalName,
  type Fts5RebuildResponse,
  type LocalDbSnapshot,
  type PreflightResponse,
  type ReconcileBatchResponse,
  type ResetResponse,
  type SchemaCheckResponse,
  type TursoUploadCheckpoint,
  type VerifyResponse,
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
  const res = await fetchJsonWithTimeout<SchemaCheckResponse>(
    "/api/admin/turso-import/schema-check",
    {
      method: "POST",
      body: JSON.stringify({ snapshots }),
    },
    45_000,
    getAuthToken,
  );
  if (res.data) return res.data;
  return {
    ok: false,
    checkedAt: new Date().toISOString(),
    sourceFingerprintSha256: "",
    results: [],
    blockers: [res.error ?? "Falha ao validar compatibilidade dos schemas."],
  };
}

export function loadUploadCheckpoint(): TursoUploadCheckpoint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(TURSO_UPLOAD_CHECKPOINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TursoUploadCheckpoint;
    if (parsed?.version !== 1 || !parsed.runId || !parsed.sourceFingerprintSha256) {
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
    // Storage quota errors should not corrupt server writes.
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
    return `turso-${crypto.randomUUID()}`;
  }
  return `turso-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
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
    | "reset"
    | "uploading"
    | "reconciling"
    | "fts5-rebuild"
    | "verifying"
    | "verified"
    | "paused"
    | "error";
  activeDb: FourDbLogicalName | null;
  activeTable: string | null;
  activeBatchIndex: number;
  totalRowsAllDbs: number;
  uploadedRowsAllDbs: number;
  rowsByDb: Record<FourDbLogicalName, { done: number; total: number }>;
  resetCompletedDbs: FourDbLogicalName[];
  completedTables: string[];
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
  verifyResponse?: VerifyResponse;
  fts5Response?: Fts5RebuildResponse;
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
      options.resumeCheckpoint.sourceFingerprintSha256 === compositeFingerprint &&
      options.resumeCheckpoint.state !== "verified",
  );

  const checkpoint: TursoUploadCheckpoint = canResume
    ? {
        ...options.resumeCheckpoint!,
        resetCompletedDbs: [...options.resumeCheckpoint!.resetCompletedDbs],
        completedTables: [...options.resumeCheckpoint!.completedTables],
        lastConfirmedBatchByTable: { ...options.resumeCheckpoint!.lastConfirmedBatchByTable },
        confirmedRowsByTable: { ...options.resumeCheckpoint!.confirmedRowsByTable },
        state: "running",
        lastError: null,
        updatedAt: new Date().toISOString(),
      }
    : {
        version: 1,
        runId: generateRunId(),
        sourceFingerprintSha256: compositeFingerprint,
        fileHashes,
        fileSizes,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        state: "running",
        resetCompletedDbs: [],
        completedTables: [],
        lastConfirmedBatchByTable: {},
        confirmedRowsByTable: {},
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
      resetCompletedDbs: [...checkpoint.resetCompletedDbs],
      completedTables: [...checkpoint.completedTables],
      message,
      logEntry,
    });
  };

  persistCheckpoint();

  try {
    // 1. Always re-validate compatibility of all 4 schemas before any destructive step
    emitProgress(
      "schema-check",
      null,
      null,
      0,
      "Validando compatibilidade dos quatro schemas no Turso...",
      "Verificando schemas remotos dos 4 bancos antes de alterar qualquer dado.",
    );
    const schemaCheck = await requestTursoSchemaCheck(snapshots, getAuthToken);
    if (!schemaCheck.ok) {
      checkpoint.state = "paused_error";
      checkpoint.lastError = schemaCheck.blockers.join(" | ");
      persistCheckpoint();
      emitProgress("error", null, null, 0, checkpoint.lastError, `Bloqueado: ${checkpoint.lastError}`);
      return { ok: false, verified: false, checkpoint, error: checkpoint.lastError };
    }

    // 2. Idempotent reset phase (only runs once per DB per checkpoint)
    const resetSet = new Set<FourDbLogicalName>(checkpoint.resetCompletedDbs);
    for (const slot of FOUR_DB_SLOTS) {
      if (resetSet.has(slot.db)) continue;

      emitProgress(
        "reset",
        slot.db,
        null,
        0,
        `Limpando tabelas de ${slot.db} em ordem segura de chaves estrangeiras...`,
        `Reset seguro iniciado em ${slot.db}.`,
      );

      const resetRes = await fetchJsonWithTimeout<ResetResponse>(
        "/api/admin/turso-import/reset",
        {
          method: "POST",
          signal,
          body: JSON.stringify({
            confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
            runId: checkpoint.runId,
            sourceFingerprintSha256: compositeFingerprint,
            db: slot.db,
            snapshot: snapshots[slot.db],
          }),
        },
        60_000,
        getAuthToken,
      );

      if (!resetRes.ok || !resetRes.data?.ok) {
        const msg = resetRes.data?.error ?? resetRes.error ?? `Falha ao limpar ${slot.db}.`;
        checkpoint.state = "paused_error";
        checkpoint.lastError = msg;
        persistCheckpoint();
        emitProgress("error", slot.db, null, 0, msg, `Erro no reset de ${slot.db}: ${msg}`);
        return { ok: false, verified: false, checkpoint, error: msg };
      }

      resetSet.add(slot.db);
      checkpoint.resetCompletedDbs = [...resetSet];
      persistCheckpoint();
      emitProgress(
        "reset",
        slot.db,
        null,
        0,
        `Tabelas limpas em ${slot.db} (${resetRes.data.triggersPreserved} trigger(s) preservados).`,
        `Reset concluído em ${slot.db}.`,
      );
    }

    // 3. Controlled batch upload per database and table in strict FK-safe insert order
    const completedTablesSet = new Set<string>(checkpoint.completedTables);

    for (const slot of FOUR_DB_SLOTS) {
      for (const table of slot.insertOrder) {
        const tableKey = `${slot.db}:${table}`;
        if (completedTablesSet.has(tableKey)) continue;

        const meta = await reader.prepareTable(slot.db, table);
        if (meta.totalRows === 0) {
          completedTablesSet.add(tableKey);
          checkpoint.completedTables = [...completedTablesSet];
          checkpoint.confirmedRowsByTable[tableKey] = 0;
          persistCheckpoint();
          emitProgress(
            "uploading",
            slot.db,
            table,
            0,
            `${slot.db}.${table} sem registros para enviar.`,
            `Tabela vazia confirmada: ${slot.db}.${table}.`,
          );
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

          if (batch.rows.length === 0) {
            break;
          }

          // Skip batches already durably confirmed in the checkpoint
          if (batchIndex <= lastConfirmedBatch) {
            batchIndex += 1;
            continue;
          }

          const isPendingReconcileTarget = Boolean(
            checkpoint.pendingBatch &&
              checkpoint.pendingBatch.db === slot.db &&
              checkpoint.pendingBatch.table === table &&
              checkpoint.pendingBatch.batchIndex === batchIndex,
          );

          const batchPayload = {
            runId: checkpoint.runId,
            db: slot.db,
            table,
            batchIndex,
            columns: batch.columns,
            rows: batch.rows,
          };

          // Write-ahead reconciliation when resuming a batch whose outcome was uncertain
          if (isPendingReconcileTarget) {
            emitProgress(
              "reconciling",
              slot.db,
              table,
              batchIndex,
              `Reconciliando lote pendente #${batchIndex + 1} em ${slot.db}.${table}...`,
              `Reconciliando lote #${batchIndex + 1} (${slot.db}.${table}) antes de reenviar.`,
            );
            const rec = await fetchJsonWithTimeout<ReconcileBatchResponse>(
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
              emitProgress(
                "uploading",
                slot.db,
                table,
                batchIndex,
                `Lote #${batchIndex + 1} já estava gravado em ${slot.db}.${table}; avançando sem duplicar.`,
                `Lote #${batchIndex + 1} reconciliado como COMMITTED.`,
              );
              batchIndex += 1;
              continue;
            }
            if (status === "unknown") {
              const msg =
                rec.data?.reason ??
                rec.error ??
                `Estado ambíguo no lote #${batchIndex + 1} de ${slot.db}.${table}. Verifique antes de retomar.`;
              checkpoint.state = "paused_ambiguous";
              checkpoint.lastError = msg;
              persistCheckpoint();
              emitProgress("paused", slot.db, table, batchIndex, msg, `Pausa segura (ambíguo): ${msg}`);
              return { ok: false, verified: false, checkpoint, error: msg };
            }
            // status === "not_committed": safe to proceed with sending this batch
          }

          // Mark batch as in-flight before sending
          checkpoint.pendingBatch = { db: slot.db, table, batchIndex };
          persistCheckpoint();

          let attempt = 0;
          let batchCommitted = false;

          while (!batchCommitted) {
            emitProgress(
              "uploading",
              slot.db,
              table,
              batchIndex,
              `Enviando ${slot.db}.${table} — lote #${batchIndex + 1} (${batch.processedRows}/${batch.totalRows} linhas)...`,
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
                "uploading",
                slot.db,
                table,
                batchIndex,
                `Erro temporário (${errorMsg}). Nova tentativa ${attempt}/${MAX_TRANSIENT_RETRIES} em ${Math.round(waitMs / 1000)}s...`,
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
                `Falha ambígua (${errorMsg}); executando reconciliação somente leitura.`,
              );

              const rec = await fetchJsonWithTimeout<ReconcileBatchResponse>(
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
                  "uploading",
                  slot.db,
                  table,
                  batchIndex,
                  `Lote #${batchIndex + 1} confirmado no Turso após reconciliação.`,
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
                `Lote #${batchIndex + 1} em estado desconhecido (${errorMsg}). Retome após verificar o banco.`;
              checkpoint.state = "paused_ambiguous";
              checkpoint.lastError = ambiguousMsg;
              persistCheckpoint();
              emitProgress("paused", slot.db, table, batchIndex, ambiguousMsg, ambiguousMsg);
              return { ok: false, verified: false, checkpoint, error: ambiguousMsg };
            }

            // Permanent error: pause immediately
            checkpoint.state = "paused_error";
            checkpoint.lastError = errorMsg;
            persistCheckpoint();
            emitProgress("error", slot.db, table, batchIndex, errorMsg, `Erro permanente: ${errorMsg}`);
            return { ok: false, verified: false, checkpoint, error: errorMsg };
          }

          batchIndex += 1;
        }

        completedTablesSet.add(tableKey);
        checkpoint.completedTables = [...completedTablesSet];
        checkpoint.confirmedRowsByTable[tableKey] = meta.totalRows;
        persistCheckpoint();
        emitProgress(
          "uploading",
          slot.db,
          table,
          batchIndex,
          `Tabela ${slot.db}.${table} concluída (${meta.totalRows} linhas).`,
          `Concluído: ${slot.db}.${table} (${meta.totalRows} linhas).`,
        );
      }
    }

    // 4. Rebuild FTS5 index and verify all 6 triggers in hikari-catalog-principal
    let fts5Response: Fts5RebuildResponse | undefined;
    if (!checkpoint.fts5Rebuilt) {
      const expectedAnimeCount = snapshots["hikari-catalog-principal"].rowCounts.catalog_anime ?? 0;
      emitProgress(
        "fts5-rebuild",
        "hikari-catalog-principal",
        "catalog_anime_fts",
        0,
        "Reconstruindo índice FTS5 e verificando os 6 triggers de busca...",
        "Iniciando reconstrução FTS5 em hikari-catalog-principal.",
      );
      const ftsRes = await fetchJsonWithTimeout<Fts5RebuildResponse>(
        "/api/admin/turso-import/fts5-rebuild",
        {
          method: "POST",
          signal,
          body: JSON.stringify({
            runId: checkpoint.runId,
            expectedAnimeCount,
          }),
        },
        90_000,
        getAuthToken,
      );
      fts5Response = ftsRes.data ?? undefined;
      if (!ftsRes.ok || !ftsRes.data?.ok) {
        const msg =
          ftsRes.data?.error ??
          ftsRes.error ??
          "Falha ao reconstruir ou validar o índice FTS5.";
        checkpoint.state = "paused_error";
        checkpoint.lastError = msg;
        persistCheckpoint();
        emitProgress("error", "hikari-catalog-principal", "catalog_anime_fts", 0, msg, msg);
        return { ok: false, verified: false, checkpoint, fts5Response, error: msg };
      }
      checkpoint.fts5Rebuilt = true;
      persistCheckpoint();
    }

    // 5. Real remote verification across all four Turso databases
    emitProgress(
      "verifying",
      null,
      null,
      0,
      "Conferindo contagens reais, índices, triggers e FTS5 nos quatro bancos Turso...",
      "Executando verificação real nos 4 bancos remotos.",
    );

    const verifyRes = await fetchJsonWithTimeout<VerifyResponse>(
      "/api/admin/turso-import/verify",
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          runId: checkpoint.runId,
          expectedCounts: {
            "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
            "hikari-entities": snapshots["hikari-entities"].rowCounts,
            "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
            "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
          },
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
        fts5Response,
        verifyResponse: verifyData,
        error: msg,
      };
    }

    checkpoint.state = "verified";
    checkpoint.verified = true;
    checkpoint.lastError = null;
    persistCheckpoint();
    emitProgress(
      "verified",
      null,
      null,
      0,
      "Envio concluído e verificado diretamente nos quatro bancos Turso!",
      "Todos os 4 bancos Turso conferidos com sucesso (contagens, schema, triggers e FTS5).",
    );

    return {
      ok: true,
      verified: true,
      checkpoint,
      fts5Response,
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
        "Envio pausado. Seus lotes confirmados foram salvos para retomada segura.",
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
