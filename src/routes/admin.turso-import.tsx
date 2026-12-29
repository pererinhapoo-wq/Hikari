import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Database,
  FileCheck2,
  Loader2,
  PauseCircle,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Undo2,
  Upload,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getBearerToken } from "@/lib/auth/client";
import { useAdminAccess } from "@/lib/auth/use-admin-access";
import {
  FOUR_DB_CONFIRMATION_TOKEN,
  FOUR_DB_SLOTS,
  FOUR_DB_TARGET_NAMES,
  computeCombinedFingerprint,
  type FourDbLogicalName,
  type LocalDbSnapshot,
  type PreflightResponse,
  type SchemaCheckResponse,
  type TursoUploadCheckpoint,
  type VerifyResponse,
  type VerifyStagingResponse,
} from "@/lib/turso-four-db-upload";
import {
  clearUploadCheckpoint,
  loadUploadCheckpoint,
  requestTursoCleanup,
  requestTursoPreflight,
  requestTursoRollback,
  requestTursoSchemaCheck,
  runFourDbUploadWorkflow,
  type BatchReaderAdapter,
  type UploadPhaseProgress,
} from "@/lib/turso-four-db-upload-client";
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from "@/workers/sqlite-validation.worker";

export const Route = createFileRoute("/admin/turso-import")({
  component: AdminTursoImportPage,
});

interface SlotFileState {
  status: "empty" | "validating" | "valid" | "invalid";
  fileName: string | null;
  fileSizeBytes: number;
  snapshot: LocalDbSnapshot | null;
  warnings: string[];
  error: string | null;
}

const INITIAL_SLOT_STATE: SlotFileState = {
  status: "empty",
  fileName: null,
  fileSizeBytes: 0,
  snapshot: null,
  warnings: [],
  error: null,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCount(n: number): string {
  return n.toLocaleString("pt-BR");
}

function totalRowsInSnapshot(snapshot: LocalDbSnapshot | null): number {
  if (!snapshot) return 0;
  return Object.values(snapshot.rowCounts).reduce((acc, count) => acc + count, 0);
}

function AdminTursoImportPage() {
  const { isAuthenticated, isAdmin, isPending: authPending } = useAdminAccess();

  const [preflight, setPreflight] = useState<PreflightResponse | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);

  const [slots, setSlots] = useState<Record<FourDbLogicalName, SlotFileState>>({
    "hikari-catalog-principal": { ...INITIAL_SLOT_STATE },
    "hikari-entities": { ...INITIAL_SLOT_STATE },
    "hikari-episodes": { ...INITIAL_SLOT_STATE },
    "hikari-public-read": { ...INITIAL_SLOT_STATE },
  });

  const [schemaCheck, setSchemaCheck] = useState<SchemaCheckResponse | null>(null);
  const [schemaCheckLoading, setSchemaCheckLoading] = useState(false);

  const [savedCheckpoint, setSavedCheckpoint] = useState<TursoUploadCheckpoint | null>(null);
  const [compositeFingerprint, setCompositeFingerprint] = useState<string | null>(null);

  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmText, setConfirmText] = useState("");

  const [isUploading, setIsUploading] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [progress, setProgress] = useState<UploadPhaseProgress | null>(null);
  const [stagingVerifyResult, setStagingVerifyResult] = useState<VerifyStagingResponse | null>(null);
  const [verifyResult, setVerifyResult] = useState<VerifyResponse | null>(null);
  const [eventLog, setEventLog] = useState<string[]>([]);

  const workerRef = useRef<Worker | null>(null);
  const pendingWorkerCalls = useRef<
    Map<
      string,
      {
        resolve: (msg: WorkerOutboundMessage) => void;
        reject: (err: Error) => void;
      }
    >
  >(new Map());
  const abortControllerRef = useRef<AbortController | null>(null);
  const callCounterRef = useRef(0);

  const appendLog = useCallback((line: string) => {
    const stamp = new Date().toLocaleTimeString("pt-BR");
    setEventLog((prev) => [`[${stamp}] ${line}`, ...prev].slice(0, 100));
  }, []);

  const ensureWorker = useCallback((): Worker => {
    if (workerRef.current) return workerRef.current;

    const worker = new Worker(
      new URL("../workers/sqlite-validation.worker.ts", import.meta.url),
      { type: "module" },
    );

    worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      const msg = event.data;
      const pending = pendingWorkerCalls.current.get(msg.requestId);
      if (!pending) return;
      pendingWorkerCalls.current.delete(msg.requestId);
      if (msg.type === "ERROR") {
        pending.reject(new Error(msg.error));
      } else {
        pending.resolve(msg);
      }
    };

    worker.onerror = (event) => {
      const err = new Error(event.message || "Falha interna no Web Worker SQLite.");
      for (const [, pending] of pendingWorkerCalls.current) {
        pending.reject(err);
      }
      pendingWorkerCalls.current.clear();
    };

    workerRef.current = worker;
    return worker;
  }, []);

  const sendWorkerRequest = useCallback(
    (
      message: Omit<WorkerInboundMessage, "requestId">,
      transfer?: Transferable[],
    ): Promise<WorkerOutboundMessage> => {
      const worker = ensureWorker();
      callCounterRef.current += 1;
      const requestId = `req-${callCounterRef.current}-${Date.now()}`;
      const payload = { ...message, requestId } as WorkerInboundMessage;
      return new Promise((resolve, reject) => {
        pendingWorkerCalls.current.set(requestId, { resolve, reject });
        if (transfer && transfer.length > 0) {
          worker.postMessage(payload, transfer);
        } else {
          worker.postMessage(payload);
        }
      });
    },
    [ensureWorker],
  );

  useEffect(() => {
    setSavedCheckpoint(loadUploadCheckpoint());
    return () => {
      abortControllerRef.current?.abort();
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      pendingWorkerCalls.current.clear();
    };
  }, []);

  const allFilesValid = useMemo(
    () =>
      FOUR_DB_TARGET_NAMES.every(
        (db) => slots[db].status === "valid" && slots[db].snapshot !== null,
      ),
    [slots],
  );

  useEffect(() => {
    if (!allFilesValid) {
      setCompositeFingerprint(null);
      return;
    }
    let cancelled = false;
    void computeCombinedFingerprint({
      "hikari-catalog-principal": slots["hikari-catalog-principal"].snapshot!.sha256,
      "hikari-entities": slots["hikari-entities"].snapshot!.sha256,
      "hikari-episodes": slots["hikari-episodes"].snapshot!.sha256,
      "hikari-public-read": slots["hikari-public-read"].snapshot!.sha256,
    }).then((hash) => {
      if (!cancelled) setCompositeFingerprint(hash);
    });
    return () => {
      cancelled = true;
    };
  }, [allFilesValid, slots]);

  const matchingCheckpoint = useMemo(() => {
    if (!savedCheckpoint || !compositeFingerprint) return null;
    if (savedCheckpoint.sourceFingerprintSha256 !== compositeFingerprint) return null;
    if (savedCheckpoint.state === "verified" || savedCheckpoint.state === "rolled_back") return null;
    return savedCheckpoint;
  }, [savedCheckpoint, compositeFingerprint]);

  const handlePreflight = useCallback(async () => {
    setPreflightLoading(true);
    appendLog("Consultando conexão e estrutura dos quatro bancos Turso...");
    try {
      const result = await requestTursoPreflight(getBearerToken);
      setPreflight(result);
      if (result.ok) {
        appendLog("Preflight aprovado: os 4 bancos Turso responderam corretamente.");
      } else {
        appendLog(`Preflight com pendências: ${result.blockers.join(" | ")}`);
      }
    } finally {
      setPreflightLoading(false);
    }
  }, [appendLog]);

  const handleFileSelected = useCallback(
    async (db: FourDbLogicalName, file: File | null) => {
      if (!file || isUploading) return;
      setSchemaCheck(null);
      setStagingVerifyResult(null);
      setVerifyResult(null);

      setSlots((prev) => ({
        ...prev,
        [db]: {
          status: "validating",
          fileName: file.name,
          fileSizeBytes: file.size,
          snapshot: null,
          warnings: [],
          error: null,
        },
      }));
      appendLog(`Validando "${file.name}" (${formatBytes(file.size)}) para ${db}...`);

      try {
        const buffer = await file.arrayBuffer();
        const response = await sendWorkerRequest(
          {
            type: "VALIDATE_AND_LOAD",
            db,
            fileName: file.name,
            fileSizeBytes: file.size,
            buffer,
          },
          [buffer],
        );

        if (response.type !== "VALIDATED") {
          throw new Error("Resposta inesperada do worker de validação.");
        }

        setSlots((prev) => ({
          ...prev,
          [db]: {
            status: "valid",
            fileName: file.name,
            fileSizeBytes: file.size,
            snapshot: response.snapshot,
            warnings: response.warnings,
            error: null,
          },
        }));
        appendLog(
          `"${file.name}" validado (${formatCount(totalRowsInSnapshot(response.snapshot))} linhas).`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Arquivo SQLite inválido.";
        setSlots((prev) => ({
          ...prev,
          [db]: {
            status: "invalid",
            fileName: file.name,
            fileSizeBytes: file.size,
            snapshot: null,
            warnings: [],
            error: msg,
          },
        }));
        appendLog(`Falha ao validar "${file.name}": ${msg}`);
      }
    },
    [isUploading, sendWorkerRequest, appendLog],
  );

  const buildSnapshotsRecord = useCallback((): Record<FourDbLogicalName, LocalDbSnapshot> | null => {
    if (!allFilesValid) return null;
    return {
      "hikari-catalog-principal": slots["hikari-catalog-principal"].snapshot!,
      "hikari-entities": slots["hikari-entities"].snapshot!,
      "hikari-episodes": slots["hikari-episodes"].snapshot!,
      "hikari-public-read": slots["hikari-public-read"].snapshot!,
    };
  }, [allFilesValid, slots]);

  const handleSchemaCheck = useCallback(async () => {
    const snapshots = buildSnapshotsRecord();
    if (!snapshots) return;
    setSchemaCheckLoading(true);
    setVerifyResult(null);
    appendLog("Comparando os 4 schemas locais com os 4 bancos Turso (somente leitura)...");
    try {
      const result = await requestTursoSchemaCheck(snapshots, getBearerToken);
      setSchemaCheck(result);
      if (result.ok) {
        appendLog("Todos os 4 schemas são compatíveis. Pronto para envio em staging.");
      } else {
        appendLog(`Incompatibilidade de schema detectada: ${result.blockers.join(" | ")}`);
      }
    } finally {
      setSchemaCheckLoading(false);
    }
  }, [buildSnapshotsRecord, appendLog]);

  const handleStartUpload = useCallback(
    async (useResume: boolean) => {
      const snapshots = buildSnapshotsRecord();
      if (!snapshots || isUploading) return;

      if (!useResume) {
        clearUploadCheckpoint();
        setSavedCheckpoint(null);
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      setIsUploading(true);
      setStagingVerifyResult(null);
      setVerifyResult(null);

      const reader: BatchReaderAdapter = {
        prepareTable: async (db, table) => {
          const res = await sendWorkerRequest({
            type: "PREPARE_TABLE_ITERATION",
            db,
            table,
          });
          if (res.type !== "TABLE_READY") {
            throw new Error(`Falha ao preparar leitura de ${db}.${table}.`);
          }
          return { columns: res.columns, totalRows: res.totalRows };
        },
        readNextBatch: async (db, table, batchIndex) => {
          const res = await sendWorkerRequest({
            type: "READ_NEXT_BATCH",
            db,
            table,
            batchIndex,
          });
          if (res.type !== "BATCH_READY") {
            throw new Error(`Falha ao ler lote #${batchIndex + 1} de ${db}.${table}.`);
          }
          return {
            columns: res.columns,
            rows: res.rows,
            done: res.done,
            processedRows: res.processedRows,
            totalRows: res.totalRows,
          };
        },
      };

      try {
        const result = await runFourDbUploadWorkflow({
          snapshots,
          reader,
          resumeCheckpoint: useResume ? matchingCheckpoint : null,
          signal: controller.signal,
          getAuthToken: getBearerToken,
          onProgress: (p) => {
            setProgress(p);
            if (p.logEntry) appendLog(p.logEntry);
          },
          onCheckpointUpdate: (cp) => {
            setSavedCheckpoint(cp);
          },
        });

        if (result.stagingVerifyResponse) {
          setStagingVerifyResult(result.stagingVerifyResponse);
        }
        if (result.verifyResponse) {
          setVerifyResult(result.verifyResponse);
        }
      } finally {
        abortControllerRef.current = null;
        setIsUploading(false);
      }
    },
    [buildSnapshotsRecord, isUploading, matchingCheckpoint, sendWorkerRequest, appendLog],
  );

  const handlePauseUpload = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const handleManualRollback = useCallback(async () => {
    if (!savedCheckpoint || maintenanceBusy || isUploading) return;
    setMaintenanceBusy(true);
    appendLog(`Executando rollback manual da geração ${savedCheckpoint.runId}...`);
    try {
      const res = await requestTursoRollback(
        savedCheckpoint.runId,
        "Rollback manual acionado pelo Admin.",
        getBearerToken,
      );
      if (res.ok) {
        appendLog("Rollback concluído: os quatro bancos foram restaurados a partir dos backups.");
      } else {
        appendLog(`Rollback com pendências: ${res.blockers.join(" | ")}`);
      }
    } finally {
      setMaintenanceBusy(false);
    }
  }, [savedCheckpoint, maintenanceBusy, isUploading, appendLog]);

  const handleCleanupBackups = useCallback(async () => {
    if (!savedCheckpoint || maintenanceBusy || isUploading) return;
    setMaintenanceBusy(true);
    appendLog(`Removendo tabelas temporárias e backups da geração ${savedCheckpoint.runId}...`);
    try {
      const res = await requestTursoCleanup(savedCheckpoint.runId, true, getBearerToken);
      if (res.ok) {
        clearUploadCheckpoint();
        setSavedCheckpoint(null);
        appendLog("Tabelas temporárias e backups da geração removidos com sucesso.");
      } else {
        appendLog(`Limpeza com pendências: ${res.errors.join(" | ")}`);
      }
    } finally {
      setMaintenanceBusy(false);
    }
  }, [savedCheckpoint, maintenanceBusy, isUploading, appendLog]);

  const handleDiscardCheckpoint = useCallback(async () => {
    if (savedCheckpoint && !isUploading && !maintenanceBusy) {
      setMaintenanceBusy(true);
      try {
        await requestTursoCleanup(savedCheckpoint.runId, false, getBearerToken);
      } finally {
        setMaintenanceBusy(false);
      }
    }
    clearUploadCheckpoint();
    setSavedCheckpoint(null);
    appendLog("Checkpoint local descartado e staging temporário limpo.");
  }, [savedCheckpoint, isUploading, maintenanceBusy, appendLog]);

  const canStartFresh =
    Boolean(preflight?.ok) &&
    allFilesValid &&
    Boolean(schemaCheck?.ok) &&
    confirmChecked &&
    confirmText.trim() === FOUR_DB_CONFIRMATION_TOKEN &&
    !isUploading;

  const canResumeNow =
    Boolean(matchingCheckpoint) &&
    Boolean(preflight?.ok) &&
    allFilesValid &&
    !isUploading;

  const overallPercent =
    progress && progress.totalRowsAllDbs > 0
      ? Math.min(100, Math.round((progress.uploadedRowsAllDbs / progress.totalRowsAllDbs) * 100))
      : 0;

  if (authPending) {
    return (
      <div className="min-h-screen bg-[#07060b] text-white flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-sm text-white/70">
          <Loader2 className="size-4 animate-spin text-[#c084fc]" />
          <span>Verificando sessão administrativa...</span>
        </div>
      </div>
    );
  }

  if (!isAuthenticated || !isAdmin) {
    return (
      <div className="min-h-screen bg-[#07060b] text-white flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-rose-500/30 bg-[#100e17] p-6 space-y-4">
          <div className="flex items-center gap-3 text-rose-400">
            <ShieldAlert className="size-6 shrink-0" />
            <h1 className="text-lg font-semibold">Acesso restrito ao Admin</h1>
          </div>
          <p className="text-sm text-white/70 leading-relaxed">
            É necessário estar autenticado com uma conta administradora do Hikari
            para conferir ou enviar dados aos bancos Turso de produção.
          </p>
          <Link
            to="/admin"
            className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-white hover:bg-white/10 transition"
          >
            <ArrowLeft className="size-4" />
            Voltar ao Admin
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#07060b] text-white pb-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 pt-6 sm:pt-10 space-y-8">
        {/* Header */}
        <header className="space-y-4">
          <Link
            to="/admin"
            className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs sm:text-sm text-white/75 hover:border-[#a855f7]/40 hover:text-white transition"
          >
            <ArrowLeft className="size-4 text-[#c084fc]" />
            Voltar ao Hikari Studio
          </Link>

          <div className="rounded-2xl border border-purple-500/20 bg-gradient-to-br from-[#120f1c] via-[#0d0b14] to-[#08070d] p-6 sm:p-8 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 text-xs font-medium text-[#c084fc]">
                <Database className="size-4" />
                Staging por Geração → Publicação Atômica por Banco (4 Bancos Existentes)
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">
                Envio Seguro dos Quatro Bancos Turso
              </h1>
              <p className="text-sm text-white/65 max-w-2xl leading-relaxed">
                Os quatro arquivos SQLite são validados localmente (<code className="text-white/85">sql.js</code>)
                e enviados primeiro para tabelas isoladas de staging dentro dos próprios bancos existentes.
                Nenhum dado em produção é apagado durante o envio. Somente após validar integridade cruzada
                e criar backup pré-publicação cada banco é atualizado em transação única (<code className="text-white/85">public-read</code> por último),
                com rollback automático em caso de falha.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void handlePreflight()}
              disabled={preflightLoading || isUploading}
              className="shrink-0 inline-flex items-center justify-center gap-2 rounded-xl bg-[#7c3aed] px-5 py-3 text-sm font-semibold text-white hover:bg-[#6d28d9] disabled:opacity-50 disabled:cursor-not-allowed transition"
            >
              {preflightLoading ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <RefreshCw className="size-4" />
              )}
              Conferir os quatro bancos Turso
            </button>
          </div>
        </header>

        {/* Step 1: Preflight Status */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <span className="inline-flex size-6 items-center justify-center rounded-lg bg-white/10 text-xs font-bold">
                1
              </span>
              Status dos quatro bancos existentes no Turso
            </h2>
            {preflight && (
              <span
                className={`text-xs font-medium ${
                  preflight.ok ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {preflight.ok ? "Todos conectados" : "Pendências detectadas"} •{" "}
                {new Date(preflight.checkedAt).toLocaleTimeString("pt-BR")}
              </span>
            )}
          </div>

          {!preflight ? (
            <div className="rounded-xl border border-white/10 bg-[#0e0c15] p-5 text-sm text-white/60">
              Clique em <strong className="text-white">“Conferir os quatro bancos Turso”</strong>{" "}
              para testar a conexão real, confirmar os destinos e inspecionar tabelas, índices e triggers.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {FOUR_DB_SLOTS.map((slot) => {
                  const status = preflight.databases.find((d) => d.db === slot.db);
                  const ok = Boolean(
                    status?.configured &&
                      status.connected &&
                      status.missingRequiredTables.length === 0,
                  );
                  return (
                    <div
                      key={slot.db}
                      className={`rounded-xl border p-4 space-y-2.5 bg-[#0e0c15] ${
                        ok ? "border-emerald-500/30" : "border-rose-500/30"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="font-mono text-sm font-semibold text-white">
                            {slot.db}
                          </div>
                          <div className="text-xs text-white/55">
                            Recebe <span className="text-white/80 font-mono">{slot.expectedFileName}</span>
                          </div>
                        </div>
                        {ok ? (
                          <CheckCircle2 className="size-5 text-emerald-400 shrink-0" />
                        ) : (
                          <XCircle className="size-5 text-rose-400 shrink-0" />
                        )}
                      </div>

                      {status?.connected ? (
                        <div className="grid grid-cols-3 gap-2 pt-1 text-xs">
                          <div className="rounded-lg bg-white/[0.03] px-2.5 py-2">
                            <div className="text-white/45">Tabelas</div>
                            <div className="font-semibold text-white">{status.tableCount}</div>
                          </div>
                          <div className="rounded-lg bg-white/[0.03] px-2.5 py-2">
                            <div className="text-white/45">Índices</div>
                            <div className="font-semibold text-white">{status.indexCount}</div>
                          </div>
                          <div className="rounded-lg bg-white/[0.03] px-2.5 py-2">
                            <div className="text-white/45">Triggers</div>
                            <div className="font-semibold text-white">{status.triggerCount}</div>
                          </div>
                        </div>
                      ) : (
                        <p className="text-xs text-rose-300">
                          {status?.error ?? "Sem conexão com o banco."}
                        </p>
                      )}
                      {status?.fts5Present !== undefined && (
                        <p className="text-xs text-white/55">
                          FTS5:{" "}
                          <span className={status.fts5Present ? "text-emerald-400" : "text-rose-400"}>
                            {status.fts5Present
                              ? `presente (${formatCount(status.fts5RowCount ?? 0)} linhas)`
                              : "ausente"}
                          </span>
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>

              {preflight.blockers.length > 0 && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 space-y-1.5 text-xs text-rose-200">
                  {preflight.blockers.map((blocker, i) => (
                    <div key={i} className="flex items-start gap-2">
                      <AlertTriangle className="size-4 shrink-0 mt-0.5 text-rose-400" />
                      <span>{blocker}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>

        {/* Step 2: Select & Validate the 4 SQLite Files */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <span className="inline-flex size-6 items-center justify-center rounded-lg bg-white/10 text-xs font-bold">
                2
              </span>
              Selecionar e validar os quatro arquivos SQLite
            </h2>
            <span className="text-xs text-white/55">
              Mapeamento fixo obrigatório • Validação local no navegador
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {FOUR_DB_SLOTS.map((slot) => {
              const state = slots[slot.db];
              const rowTotal = totalRowsInSnapshot(state.snapshot);
              return (
                <div
                  key={slot.db}
                  className={`rounded-xl border bg-[#0e0c15] p-5 space-y-3 ${
                    state.status === "valid"
                      ? "border-emerald-500/30"
                      : state.status === "invalid"
                        ? "border-rose-500/30"
                        : "border-white/10"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="font-mono text-sm font-semibold text-white">
                        {slot.expectedFileName} → {slot.db}
                      </div>
                      <p className="text-xs text-white/55 mt-0.5">{slot.description}</p>
                    </div>
                    {state.status === "validating" && (
                      <Loader2 className="size-5 animate-spin text-[#c084fc] shrink-0" />
                    )}
                    {state.status === "valid" && (
                      <FileCheck2 className="size-5 text-emerald-400 shrink-0" />
                    )}
                    {state.status === "invalid" && (
                      <XCircle className="size-5 text-rose-400 shrink-0" />
                    )}
                  </div>

                  <label className="block">
                    <span className="sr-only">Selecionar {slot.expectedFileName}</span>
                    <input
                      type="file"
                      accept=".db,.sqlite,.sqlite3"
                      disabled={isUploading || state.status === "validating"}
                      onChange={(e) => {
                        const file = e.target.files?.[0] ?? null;
                        void handleFileSelected(slot.db, file);
                      }}
                      className="block w-full text-xs text-white/75 file:mr-3 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:py-2 file:text-xs file:font-medium file:text-white hover:file:bg-white/15 file:cursor-pointer disabled:opacity-50"
                    />
                  </label>

                  {state.status === "valid" && state.snapshot && (
                    <div className="space-y-2 text-xs text-white/70 pt-1">
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        <span>
                          Tamanho: <strong className="text-white">{formatBytes(state.fileSizeBytes)}</strong>
                        </span>
                        <span>
                          Registros: <strong className="text-white">{formatCount(rowTotal)}</strong>
                        </span>
                        <span>
                          Integridade: <strong className="text-emerald-400">OK</strong>
                        </span>
                        <span>
                          FKs: <strong className="text-emerald-400">OK</strong>
                        </span>
                      </div>
                      <div className="font-mono text-[11px] text-white/45 truncate">
                        SHA-256: {state.snapshot.sha256}
                      </div>
                      {state.warnings.map((w, i) => (
                        <div key={i} className="text-amber-300 flex items-start gap-1.5">
                          <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {state.status === "invalid" && state.error && (
                    <p className="text-xs text-rose-300 leading-relaxed">{state.error}</p>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Step 3: Schema Compatibility Gate */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <span className="inline-flex size-6 items-center justify-center rounded-lg bg-white/10 text-xs font-bold">
                3
              </span>
              Compatibilidade dos schemas (somente leitura)
            </h2>
            <button
              type="button"
              onClick={() => void handleSchemaCheck()}
              disabled={!allFilesValid || schemaCheckLoading || isUploading}
              className="inline-flex items-center gap-2 rounded-xl border border-[#a855f7]/40 bg-[#a855f7]/15 px-4 py-2 text-xs sm:text-sm font-medium text-[#e9d5ff] hover:bg-[#a855f7]/25 disabled:opacity-45 disabled:cursor-not-allowed transition"
            >
              {schemaCheckLoading ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <ShieldCheck className="size-4" />
              )}
              Validar compatibilidade dos 4 schemas
            </button>
          </div>

          {schemaCheck && (
            <div
              className={`rounded-xl border p-4 space-y-3 ${
                schemaCheck.ok
                  ? "border-emerald-500/30 bg-emerald-500/[0.06]"
                  : "border-rose-500/30 bg-rose-500/[0.08]"
              }`}
            >
              <div className="flex items-center gap-2 text-sm font-semibold">
                {schemaCheck.ok ? (
                  <>
                    <CheckCircle2 className="size-4 text-emerald-400" />
                    <span className="text-emerald-300">
                      Os quatro schemas locais batem com os quatro bancos Turso.
                    </span>
                  </>
                ) : (
                  <>
                    <XCircle className="size-4 text-rose-400" />
                    <span className="text-rose-300">
                      Incompatibilidade detectada — nenhum dado foi alterado.
                    </span>
                  </>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                {schemaCheck.results.map((r) => (
                  <div
                    key={r.db}
                    className="rounded-lg bg-black/30 border border-white/10 p-3 space-y-1"
                  >
                    <div className="flex items-center justify-between font-mono">
                      <span className="text-white">{r.db}</span>
                      <span className={r.compatible ? "text-emerald-400" : "text-rose-400"}>
                        {r.compatible ? "COMPATÍVEL" : "DIVERGENTE"}
                      </span>
                    </div>
                    <div className="text-white/55">
                      Índices: {r.remoteIndexCount} • Triggers: {r.remoteTriggerCount}
                      {r.controlTablesPreserved.length > 0 &&
                        ` • Preservadas: ${r.controlTablesPreserved.join(", ")}`}
                    </div>
                    {!r.compatible && (
                      <div className="text-rose-300 space-y-0.5 pt-1">
                        {r.missing.length > 0 && <div>Ausentes: {r.missing.join(", ")}</div>}
                        {r.unexpected.length > 0 && <div>Extras: {r.unexpected.join(", ")}</div>}
                        {r.changed.length > 0 && <div>Divergentes: {r.changed.join(", ")}</div>}
                        {r.error && <div>{r.error}</div>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Resume Banner */}
        {matchingCheckpoint && !isUploading && (
          <section className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-amber-200 flex items-center gap-2">
                  <RotateCcw className="size-4" />
                  Geração anterior detectada ({matchingCheckpoint.genSuffix})
                </h3>
                <p className="text-xs text-amber-100/80 leading-relaxed">
                  Estado: <strong>{matchingCheckpoint.state}</strong> • Tabelas concluídas em staging:{" "}
                  <strong>{matchingCheckpoint.completedTables.length}</strong> • Publicados:{" "}
                  <strong>{matchingCheckpoint.publishedDbs.length}/4</strong>. Na retomada, o servidor
                  reconcilia os recibos gravados no Turso antes de reenviar qualquer lote.
                  {matchingCheckpoint.lastError ? ` Último erro: ${matchingCheckpoint.lastError}` : ""}
                </p>
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleStartUpload(true)}
                  disabled={!canResumeNow}
                  className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-semibold text-black hover:bg-amber-400 disabled:opacity-50 transition"
                >
                  <Play className="size-3.5" />
                  Retomar geração
                </button>
                <button
                  type="button"
                  onClick={() => void handleDiscardCheckpoint()}
                  disabled={maintenanceBusy}
                  className="rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs text-white/80 hover:bg-white/10 disabled:opacity-50 transition"
                >
                  Descartar e limpar staging
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Step 4: Execute Upload */}
        <section className="rounded-2xl border border-white/10 bg-[#0e0c15] p-6 space-y-5">
          <div className="space-y-2">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <span className="inline-flex size-6 items-center justify-center rounded-lg bg-white/10 text-xs font-bold">
                4
              </span>
              Confirmar envio em staging e publicação por geração
            </h2>
            <p className="text-xs text-white/60 leading-relaxed">
              O Turso não oferece transação distribuída (2PC) entre quatro bancos separados. Por isso,
              a importação carrega primeiro todos os lotes em tabelas isoladas <code className="text-white/80">_hks_*</code>{" "}
              (produção intacta), valida integridade cruzada entre catálogo, entidades, episódios,
              <code className="text-white/80"> episode_sources</code> e leitura pública, cria backups{" "}
              <code className="text-white/80">_hkb_*</code> e só então publica cada banco em transação única
              (<code className="text-white/80">public-read</code> por último). Se qualquer banco falhar,
              um rollback reverso automático restaura os bancos já publicados.
            </p>
          </div>

          <div className="space-y-3 border-t border-white/10 pt-4">
            <label className="flex items-start gap-2.5 text-xs text-white/80 cursor-pointer">
              <input
                type="checkbox"
                checked={confirmChecked}
                disabled={isUploading}
                onChange={(e) => setConfirmChecked(e.target.checked)}
                className="mt-0.5 rounded border-white/25 bg-black/40"
              />
              <span>
                Confirmo que quero validar em staging e publicar a nova geração nos quatro bancos
                Turso existentes, preservando <code className="text-white/85">episode_sources</code>,
                índices, triggers, FTS5 e tabelas de controle.
              </span>
            </label>

            <div className="flex flex-col sm:flex-row gap-3 sm:items-center">
              <input
                type="text"
                value={confirmText}
                disabled={isUploading}
                onChange={(e) => setConfirmText(e.target.value)}
                placeholder={`Digite ${FOUR_DB_CONFIRMATION_TOKEN}`}
                className="flex-1 rounded-xl border border-white/15 bg-black/40 px-3.5 py-2.5 text-xs sm:text-sm font-mono text-white placeholder:text-white/30 focus:outline-none focus:border-[#a855f7]/60"
              />

              {isUploading ? (
                <button
                  type="button"
                  onClick={handlePauseUpload}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-semibold text-black hover:bg-amber-400 transition"
                >
                  <PauseCircle className="size-4" />
                  Pausar com segurança
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleStartUpload(false)}
                  disabled={!canStartFresh}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#7c3aed] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#6d28d9] disabled:opacity-45 disabled:cursor-not-allowed transition"
                >
                  <Upload className="size-4" />
                  Iniciar staging e publicação
                </button>
              )}
            </div>
          </div>

          {/* Live Progress */}
          {progress && (
            <div className="space-y-4 border-t border-white/10 pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-medium text-white flex items-center gap-2">
                  {isUploading && <Loader2 className="size-4 animate-spin text-[#c084fc]" />}
                  {progress.phase === "verified" && (
                    <CheckCircle2 className="size-4 text-emerald-400" />
                  )}
                  {(progress.phase === "error" ||
                    progress.phase === "paused" ||
                    progress.phase === "rolled-back") && (
                    <AlertTriangle className="size-4 text-amber-400" />
                  )}
                  {progress.message}
                </span>
                <span className="font-mono text-xs text-white/65">
                  {formatCount(progress.uploadedRowsAllDbs)} / {formatCount(progress.totalRowsAllDbs)} linhas ({overallPercent}%)
                </span>
              </div>

              <div className="h-2.5 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    progress.phase === "verified"
                      ? "bg-emerald-500"
                      : progress.phase === "error"
                        ? "bg-rose-500"
                        : progress.phase === "rolled-back"
                          ? "bg-amber-500"
                          : "bg-[#a855f7]"
                  }`}
                  style={{ width: `${overallPercent}%` }}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                {FOUR_DB_SLOTS.map((slot) => {
                  const stat = progress.rowsByDb[slot.db];
                  const pct =
                    stat.total > 0 ? Math.min(100, Math.round((stat.done / stat.total) * 100)) : 0;
                  const published = progress.publishedDbs.includes(slot.db);
                  return (
                    <div
                      key={slot.db}
                      className="rounded-lg bg-black/30 border border-white/10 p-3 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="font-mono text-[11px] text-white/85 truncate">
                          {slot.db}
                        </div>
                        {published && (
                          <span className="text-[10px] font-medium text-emerald-400 shrink-0">
                            PUBLICADO
                          </span>
                        )}
                      </div>
                      <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                        <div
                          className={`h-full transition-all duration-200 ${
                            published ? "bg-emerald-500" : "bg-[#c084fc]"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex justify-between text-white/55 font-mono text-[11px]">
                        <span>{formatCount(stat.done)}</span>
                        <span>{pct}%</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Cross-DB Staging Integrity Issues */}
        {stagingVerifyResult && !stagingVerifyResult.ok && (
          <section className="rounded-xl border border-rose-500/35 bg-rose-500/[0.08] p-5 space-y-2 text-xs text-rose-200">
            <h3 className="text-sm font-semibold text-rose-300 flex items-center gap-2">
              <XCircle className="size-4" />
              Publicação bloqueada na validação cruzada de staging (produção intacta)
            </h3>
            {stagingVerifyResult.blockers.map((b, i) => (
              <div key={i}>• {b}</div>
            ))}
          </section>
        )}

        {/* Step 5: Real Verification Result + Backup Controls */}
        {verifyResult && (
          <section
            className={`rounded-2xl border p-6 space-y-4 ${
              verifyResult.verified
                ? "border-emerald-500/35 bg-emerald-500/[0.06]"
                : "border-rose-500/35 bg-rose-500/[0.08]"
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div className="flex items-center gap-2.5">
                {verifyResult.verified ? (
                  <CheckCircle2 className="size-6 text-emerald-400" />
                ) : (
                  <XCircle className="size-6 text-rose-400" />
                )}
                <div>
                  <h3 className="text-base font-semibold">
                    {verifyResult.verified
                      ? "Publicação concluída e verificada nos quatro bancos Turso"
                      : "Verificação real encontrou divergências"}
                  </h3>
                  <p className="text-xs text-white/65">
                    Conferido em {new Date(verifyResult.checkedAt).toLocaleString("pt-BR")}
                  </p>
                </div>
              </div>

              {savedCheckpoint && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleManualRollback()}
                    disabled={maintenanceBusy || isUploading}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 transition"
                  >
                    <Undo2 className="size-3.5" />
                    Reverter geração (Rollback)
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCleanupBackups()}
                    disabled={maintenanceBusy || isUploading}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs text-white/80 hover:bg-white/10 disabled:opacity-50 transition"
                  >
                    <Trash2 className="size-3.5" />
                    Remover backups _hkb_
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              {verifyResult.results.map((r) => (
                <div
                  key={r.db}
                  className="rounded-xl bg-black/30 border border-white/10 p-4 space-y-2"
                >
                  <div className="flex items-center justify-between font-mono font-semibold">
                    <span>{r.db}</span>
                    <span className={r.ok ? "text-emerald-400" : "text-rose-400"}>
                      {r.ok ? "OK" : "DIVERGENTE"}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {Object.entries(r.counts).map(([table, c]) => (
                      <div key={table} className="flex justify-between font-mono text-[11px]">
                        <span className="text-white/70">{table}</span>
                        <span className={c.match ? "text-emerald-300" : "text-rose-300"}>
                          {formatCount(c.actual)} / {formatCount(c.expected)}
                        </span>
                      </div>
                    ))}
                    {r.fts5 && (
                      <div className="flex justify-between font-mono text-[11px] pt-1 border-t border-white/10">
                        <span className="text-white/70">catalog_anime_fts ({r.fts5.integrityCheck})</span>
                        <span className={r.fts5.match ? "text-emerald-300" : "text-rose-300"}>
                          {formatCount(r.fts5.actual)} / {formatCount(r.fts5.expected)}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="text-white/50 pt-1">
                    Índices: {r.indexCount} • Triggers: {r.triggerCount}
                    {r.missingTriggers.length > 0 &&
                      ` • Ausentes: ${r.missingTriggers.join(", ")}`}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Activity Log */}
        {eventLog.length > 0 && (
          <section className="rounded-xl border border-white/10 bg-[#0c0a12] p-4 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-white/50">
              Registro desta sessão
            </h3>
            <div className="max-h-48 overflow-y-auto space-y-1 font-mono text-[11px] text-white/70">
              {eventLog.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
