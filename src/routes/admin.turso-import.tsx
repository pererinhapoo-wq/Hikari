import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Database,
  FileArchive,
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
import {
  loadArtifactZipForResume,
  loadCatalogSqliteForResume,
  saveArtifactZipForResume,
  saveCatalogSqliteForResume,
} from "@/lib/turso-import-source-storage";
import { useAdminAccess } from "@/lib/auth/use-admin-access";
import {
  FOUR_DB_CONFIRMATION_TOKEN,
  THREE_DB_CONFIRMATION_TOKEN,
  CATALOG_ONLY_CONFIRMATION_TOKEN,
  FOUR_DB_SLOTS,
  FOUR_DB_TARGET_NAMES,
  computeCombinedFingerprint,
  deriveGenerationSuffix,
  type FourDbLogicalName,
  type LocalDbSnapshot,
  type PreflightResponse,
  type SchemaCheckResponse,
  type TursoUploadCheckpoint,
  type VerifyResponse,
  type VerifyStagingResponse,
  type GenerationStatusResponse,
} from "@/lib/turso-four-db-upload";
import {
  clearUploadCheckpoint,
  loadUploadCheckpoint,
  saveUploadCheckpoint,
  requestTursoCleanup,
  requestTursoPreflight,
  requestTursoPublishRemainingThree,
  requestTursoGenerationStatus,
  requestTursoRollback,
  requestTursoSchemaCheck,
  runFourDbUploadWorkflow,
  type BatchReaderAdapter,
  type UploadPhaseProgress,
} from "@/lib/turso-four-db-upload-client";
import {
  extractAndVerifyArtifactZip,
  extractSingleCatalogSqlite,
  verifySnapshotCountsAgainstManifest,
  type ArtifactZipInspectionResult,
} from "@/lib/turso-artifact-zip-client";
import {
  loadCatalogOnlyCheckpoint,
  saveCatalogOnlyCheckpoint,
  runCatalogOnlyUploadWorkflow,
  requestCatalogOnlyPublish,
  requestCatalogOnlyStatus,
  requestCatalogOnlyVerify,
  type CatalogOnlyCheckpoint,
} from "@/lib/turso-catalog-only-upload-client";
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from "@/workers/sqlite-validation.worker";

export const Route = createFileRoute("/admin/turso-import")({
  component: AdminTursoImportPage,
});

type WorkerRequestPayload = WorkerInboundMessage extends infer M
  ? M extends WorkerInboundMessage
    ? Omit<M, "requestId">
    : never
  : never;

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
  const [remoteRecoveryBusy, setRemoteRecoveryBusy] = useState(false);
  const [remainingPublishBusy, setRemainingPublishBusy] = useState(false);
  const [remainingPublishConfirmed, setRemainingPublishConfirmed] = useState(false);
  const [remainingPublishConfirmText, setRemainingPublishConfirmText] = useState("");
  const [remainingPublishFeedback, setRemainingPublishFeedback] = useState<string | null>(null);
  const [progress, setProgress] = useState<UploadPhaseProgress | null>(null);
  const [stagingVerifyResult, setStagingVerifyResult] = useState<VerifyStagingResponse | null>(null);
  const [verifyResult, setVerifyResult] = useState<VerifyResponse | null>(null);
  const [eventLog, setEventLog] = useState<string[]>([]);

  const [catalogOnlyFile, setCatalogOnlyFile] = useState<SlotFileState>({ ...INITIAL_SLOT_STATE });
  const [catalogOnlyCheckpoint, setCatalogOnlyCheckpoint] = useState<CatalogOnlyCheckpoint | null>(null);
  const [catalogOnlyBusy, setCatalogOnlyBusy] = useState(false);
  const [catalogOnlyProgress, setCatalogOnlyProgress] = useState<UploadPhaseProgress | null>(null);
  const [catalogOnlyFeedback, setCatalogOnlyFeedback] = useState<string | null>(null);
  const [catalogOnlySchemaCheck, setCatalogOnlySchemaCheck] = useState<SchemaCheckResponse | null>(null);
  const [catalogOnlyPublishConfirmed, setCatalogOnlyPublishConfirmed] = useState(false);
  const [catalogOnlyPublishConfirmText, setCatalogOnlyPublishConfirmText] = useState("");
  const [catalogOnlyStatusLoading, setCatalogOnlyStatusLoading] = useState(false);
  const [catalogOnlyRemoteStatus, setCatalogOnlyRemoteStatus] = useState<GenerationStatusResponse | null>(null);

  const [artifactZipBusy, setArtifactZipBusy] = useState(false);
  const [artifactStatusMessage, setArtifactStatusMessage] = useState<string | null>(null);
  const [artifactInspection, setArtifactInspection] = useState<ArtifactZipInspectionResult | null>(null);
  const [artifactDbProgress, setArtifactDbProgress] = useState<
    Record<FourDbLogicalName, { label: string; percent: number } | null>
  >({
    "hikari-catalog-principal": null,
    "hikari-entities": null,
    "hikari-episodes": null,
    "hikari-public-read": null,
  });
  const [artifactCountErrors, setArtifactCountErrors] = useState<string[]>([]);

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
  const sourceRestoreStartedRef = useRef(false);
  const manualSourceSelectedRef = useRef(false);
  const catalogManualSourceSelectedRef = useRef(false);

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
      message: WorkerRequestPayload,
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
    setCatalogOnlyCheckpoint(loadCatalogOnlyCheckpoint());
    let cancelled = false;

    // Restore the catalog SQLite from IndexedDB after a reload/browser restart.
    // The checkpoint alone is not enough: the worker must reload the exact
    // source file before the resumable upload can continue.
    void (async () => {
      try {
        const saved = await loadCatalogSqliteForResume();
        if (!saved || cancelled || catalogManualSourceSelectedRef.current) return;

        setCatalogOnlyFile({
          status: "validating",
          fileName: saved.fileName,
          fileSizeBytes: saved.fileSizeBytes,
          snapshot: null,
          warnings: [],
          error: null,
        });
        setCatalogOnlyFeedback("Restaurando o SQLite do catálogo salvo neste navegador...");
        appendLog("Retomada do catálogo: recuperando o SQLite preservado no armazenamento local.");

        const buffer = await saved.blob.arrayBuffer();
        if (cancelled || catalogManualSourceSelectedRef.current) return;
        const response = await sendWorkerRequest(
          {
            type: "VALIDATE_AND_LOAD",
            db: "hikari-catalog-principal",
            catalogOnly: true,
            fileName: "catalog.db",
            fileSizeBytes: saved.fileSizeBytes,
            buffer,
          },
          [buffer],
        );
        if (cancelled || catalogManualSourceSelectedRef.current) return;
        if (response.type !== "VALIDATED" || response.db !== "hikari-catalog-principal") {
          throw new Error("Resposta inesperada ao restaurar o SQLite salvo do catálogo.");
        }

        setCatalogOnlyFile({
          status: "valid",
          fileName: saved.fileName,
          fileSizeBytes: saved.fileSizeBytes,
          snapshot: response.snapshot,
          warnings: response.warnings,
          error: null,
        });
        const rowCount = response.snapshot.rowCounts.catalog_anime ?? 0;
        const message = "SQLite restaurado automaticamente: " + formatCount(rowCount) +
          " animes. O checkpoint de envio foi recuperado; destino: hikari-catalog-principal-2.";
        setCatalogOnlyFeedback(message);
        appendLog(message);
      } catch (error) {
        if (cancelled || catalogManualSourceSelectedRef.current) return;
        const message = error instanceof Error ? error.message : "Falha ao restaurar o SQLite do catálogo.";
        setCatalogOnlyFile({ ...INITIAL_SLOT_STATE, status: "invalid", error: message });
        setCatalogOnlyFeedback("Não foi possível restaurar o SQLite salvo. O checkpoint foi mantido; selecione novamente o arquivo para continuar.");
        appendLog("Falha na retomada automática do catálogo: " + message);
      }
    })();

    return () => {
      cancelled = true;
      abortControllerRef.current?.abort();
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      pendingWorkerCalls.current.clear();
    };
  }, [sendWorkerRequest, appendLog]);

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

  const buildSnapshotsRecord = useCallback((): Record<FourDbLogicalName, LocalDbSnapshot> | null => {
    if (!allFilesValid) return null;
    return {
      "hikari-catalog-principal": slots["hikari-catalog-principal"].snapshot!,
      "hikari-entities": slots["hikari-entities"].snapshot!,
      "hikari-episodes": slots["hikari-episodes"].snapshot!,
      "hikari-public-read": slots["hikari-public-read"].snapshot!,
    };
  }, [allFilesValid, slots]);

  const handleRecoverKnownGeneration = useCallback(async () => {
    const snapshots = buildSnapshotsRecord();
    if (!snapshots || !compositeFingerprint || remoteRecoveryBusy) return;

    const runId = "turso_ecbdd3e57aa74b7cb319b09eec710dd8";
    setRemoteRecoveryBusy(true);
    appendLog(`Recuperando checkpoint remoto da geração existente ${runId} (somente leitura)...`);
    try {
      const livePreflight = await requestTursoPreflight(getBearerToken);
      setPreflight(livePreflight);
      if (!livePreflight.ok) {
        appendLog(`Recuperação bloqueada pelo preflight: ${livePreflight.blockers.join(" | ")}`);
        return;
      }

      const remote = await requestTursoGenerationStatus(runId, getBearerToken);
      if (!remote.ok) {
        appendLog("Não foi possível consultar os recibos remotos. Nenhum dado foi alterado.");
        return;
      }

      const byDb = new Map(remote.databases.map((item) => [item.db, item]));
      const missing = FOUR_DB_TARGET_NAMES.filter((db) => !byDb.get(db)?.exists);
      if (missing.length > 0) {
        appendLog(`Recuperação bloqueada: a geração não foi encontrada nos bancos ${missing.join(", ")}. Nenhum dado foi alterado.`);
        return;
      }

      const fingerprintMismatches = FOUR_DB_TARGET_NAMES.filter(
        (db) => byDb.get(db)?.sourceFingerprintSha256 !== compositeFingerprint,
      );
      if (fingerprintMismatches.length > 0) {
        appendLog(`Recuperação bloqueada: fingerprint remoto não confere em ${fingerprintMismatches.join(", ")}. Nenhum dado foi alterado.`);
        return;
      }

      const now = new Date().toISOString();
      const checkpoint: TursoUploadCheckpoint = {
        version: 2,
        mode: "generation_staging",
        runId,
        genSuffix: await deriveGenerationSuffix(runId),
        sourceFingerprintSha256: compositeFingerprint,
        fileHashes: {
          "hikari-catalog-principal": snapshots["hikari-catalog-principal"].sha256,
          "hikari-entities": snapshots["hikari-entities"].sha256,
          "hikari-episodes": snapshots["hikari-episodes"].sha256,
          "hikari-public-read": snapshots["hikari-public-read"].sha256,
        },
        fileSizes: {
          "hikari-catalog-principal": snapshots["hikari-catalog-principal"].fileSizeBytes,
          "hikari-entities": snapshots["hikari-entities"].fileSizeBytes,
          "hikari-episodes": snapshots["hikari-episodes"].fileSizeBytes,
          "hikari-public-read": snapshots["hikari-public-read"].fileSizeBytes,
        },
        startedAt: now,
        updatedAt: now,
        state: "staging",
        preparedDbs: FOUR_DB_TARGET_NAMES.filter((db) => byDb.get(db)?.exists),
        completedTables: [],
        lastConfirmedBatchByTable: {},
        confirmedRowsByTable: {},
        stagingVerified: false,
        publishedDbs: [],
        fts5Rebuilt: false,
        verified: false,
        pendingBatch: null,
        lastError: "Checkpoint local reconstruído a partir dos recibos remotos; reconciliação pendente.",
      };
      saveUploadCheckpoint(checkpoint);
      setSavedCheckpoint(checkpoint);
      appendLog("Checkpoint recuperado com sucesso. A geração remota e os quatro fingerprints conferem; nenhum lote foi reenviado e nenhum dado foi publicado.");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Falha ao recuperar checkpoint remoto.";
      appendLog(`Recuperação não concluída: ${message}. Nenhum dado foi alterado.`);
    } finally {
      setRemoteRecoveryBusy(false);
    }
  }, [buildSnapshotsRecord, compositeFingerprint, remoteRecoveryBusy, appendLog]);

  const handleFileSelected = useCallback(
    async (db: FourDbLogicalName, file: File | null) => {
      if (!file || isUploading || artifactZipBusy) return;
      setSchemaCheck(null);
      setStagingVerifyResult(null);
      setVerifyResult(null);
      setArtifactInspection(null);
      setArtifactCountErrors([]);
      setArtifactStatusMessage(null);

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
    [isUploading, artifactZipBusy, sendWorkerRequest, appendLog],
  );

  const handleCatalogOnlyFileSelected = useCallback(
    async (file: File | null) => {
      if (!file || isUploading || catalogOnlyBusy || artifactZipBusy) return;
      catalogManualSourceSelectedRef.current = true;
      // Selecting this ZIP card is always a catalog-principal-2-only operation.
      // Clear any stale four-database artifact inspection from an earlier selection.
      setArtifactInspection(null);
      setArtifactCountErrors([]);
      setArtifactStatusMessage(null);
      setCatalogOnlyFile({
        status: "validating",
        fileName: file.name,
        fileSizeBytes: file.size,
        snapshot: null,
        warnings: [],
        error: null,
      });
      setCatalogOnlyFeedback("Validando o SQLite localmente; nenhuma consulta ao Turso será feita nesta etapa.");
      setCatalogOnlyProgress(null);
      appendLog("Validando o arquivo de catálogo isolado: " + file.name);
      try {
        const selectedSqlite = file.name.toLowerCase().endsWith(".zip")
          ? await extractSingleCatalogSqlite(file)
          : {
              fileName: file.name,
              fileSizeBytes: file.size,
              buffer: await file.arrayBuffer(),
            };

        // Persist only the extracted SQLite, never the source ZIP. This keeps
        // resume/upload aligned with the catalog-only filename contract.
        try {
          const resumableCatalog = new File(
            [selectedSqlite.buffer],
            "catalog.db",
            { type: "application/vnd.sqlite3" },
          );
          await saveCatalogSqliteForResume(resumableCatalog);
          appendLog("Somente o SQLite extraído do catálogo foi preservado para retomada.");
        } catch (storageError) {
          appendLog("Aviso: não foi possível preservar o SQLite do catálogo neste navegador: " +
            (storageError instanceof Error ? storageError.message : "erro de armazenamento") +
            ". A retomada após fechar o navegador exigirá selecionar o arquivo novamente.");
        }

        setCatalogOnlyFile((current) => ({
          ...current,
          fileName: selectedSqlite.fileName,
          fileSizeBytes: selectedSqlite.fileSizeBytes,
        }));
        const response = await sendWorkerRequest(
          {
            type: "VALIDATE_AND_LOAD",
            db: "hikari-catalog-principal",
            catalogOnly: true,
            fileName: "catalog.db",
            fileSizeBytes: selectedSqlite.fileSizeBytes,
            buffer: selectedSqlite.buffer,
          },
          [selectedSqlite.buffer],
        );
        if (response.type !== "VALIDATED" || response.db !== "hikari-catalog-principal") {
          throw new Error("Resposta inesperada na validação do SQLite de catálogo.");
        }
        setCatalogOnlyFile({
          status: "valid",
          fileName: selectedSqlite.fileName,
          fileSizeBytes: selectedSqlite.fileSizeBytes,
          snapshot: response.snapshot,
          warnings: response.warnings,
          error: null,
        });
        const rowCount = response.snapshot.rowCounts.catalog_anime ?? 0;
        const message = "SQLite válido: " + formatCount(rowCount) +
          " animes. Destino configurado: hikari-catalog-principal-2.";
        setCatalogOnlyFeedback(message);
        appendLog(message);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Arquivo SQLite de catálogo inválido.";
        setCatalogOnlyFile({
          status: "invalid",
          fileName: file.name,
          fileSizeBytes: file.size,
          snapshot: null,
          warnings: [],
          error: message,
        });
        setCatalogOnlyFeedback(message);
        appendLog("Falha na validação do catálogo isolado: " + message);
      }
    },
    [isUploading, catalogOnlyBusy, artifactZipBusy, sendWorkerRequest, appendLog],
  );

  const handleArtifactZipSelected = useCallback(
    async (file: File | null) => {
      if (!file || isUploading || artifactZipBusy) return;
      manualSourceSelectedRef.current = true;
      setSchemaCheck(null);
      setStagingVerifyResult(null);
      setVerifyResult(null);
      setArtifactInspection(null);
      setArtifactCountErrors([]);
      setArtifactZipBusy(true);
      setArtifactStatusMessage(`Abrindo artefato "${file.name}" (${formatBytes(file.size)})...`);
      setArtifactDbProgress({
        "hikari-catalog-principal": null,
        "hikari-entities": null,
        "hikari-episodes": null,
        "hikari-public-read": null,
      });
      setSlots({
        "hikari-catalog-principal": { ...INITIAL_SLOT_STATE },
        "hikari-entities": { ...INITIAL_SLOT_STATE },
        "hikari-episodes": { ...INITIAL_SLOT_STATE },
        "hikari-public-read": { ...INITIAL_SLOT_STATE },
      });
      appendLog(`Iniciando leitura e extração do artefato ZIP "${file.name}" (${formatBytes(file.size)})...`);

      const validatedSnapshots: Partial<Record<FourDbLogicalName, LocalDbSnapshot>> = {};
      const workerErrors = new Map<FourDbLogicalName, string>();

      let sourceSaveWarning = "";
      try {
        try {
          await saveArtifactZipForResume(file);
          appendLog(`ZIP preservado neste navegador para retomada: ${file.name}.`);
        } catch (storageError) {
          sourceSaveWarning = storageError instanceof Error
            ? storageError.message
            : "Não foi possível preservar o ZIP neste navegador.";
          appendLog(`AVISO: ${sourceSaveWarning} O envio pode ser retomado apenas se o ZIP for selecionado novamente.`);
        }

        const result = await extractAndVerifyArtifactZip(file, {
          keepBuffers: false,
          onProgress: (p) => {
            setArtifactStatusMessage(p.message);
            if (p.db) {
              const label =
                p.phase === "extracting"
                  ? "Extraindo"
                  : p.phase === "hashing"
                    ? "Conferindo SHA-256"
                    : "Validando";
              setArtifactDbProgress((prev) => ({
                ...prev,
                [p.db!]: { label, percent: p.percent ?? 0 },
              }));
            }
          },
          onDatabaseExtracted: async (extracted) => {
            const { db, fileName, fileSizeBytes, buffer } = extracted;
            setArtifactDbProgress((prev) => ({
              ...prev,
              [db]: { label: "Validando SQLite", percent: 100 },
            }));
            setSlots((prev) => ({
              ...prev,
              [db]: {
                status: "validating",
                fileName,
                fileSizeBytes,
                snapshot: null,
                warnings: [],
                error: null,
              },
            }));
            appendLog(`Validando "${fileName}" (${formatBytes(fileSizeBytes)}) extraído para ${db}...`);

            try {
              const response = await sendWorkerRequest(
                {
                  type: "VALIDATE_AND_LOAD",
                  db,
                  fileName,
                  fileSizeBytes,
                  buffer,
                  fts5ManifestVerified: extracted.fts5ManifestVerified,
                  fts5ManifestRowCount: extracted.fts5ManifestRowCount,
                },
                [buffer],
              );

              if (response.type !== "VALIDATED") {
                throw new Error("Resposta inesperada do worker de validação.");
              }

              validatedSnapshots[db] = response.snapshot;
              setSlots((prev) => ({
                ...prev,
                [db]: {
                  status: "valid",
                  fileName,
                  fileSizeBytes,
                  snapshot: response.snapshot,
                  warnings: response.warnings,
                  error: null,
                },
              }));
              setArtifactDbProgress((prev) => ({
                ...prev,
                [db]: { label: "Validado", percent: 100 },
              }));
              appendLog(
                `"${fileName}" validado (${formatCount(totalRowsInSnapshot(response.snapshot))} linhas).`,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : "Arquivo SQLite inválido.";
              workerErrors.set(db, msg);
              setSlots((prev) => ({
                ...prev,
                [db]: {
                  status: "invalid",
                  fileName,
                  fileSizeBytes,
                  snapshot: null,
                  warnings: [],
                  error: msg,
                },
              }));
              setArtifactDbProgress((prev) => ({
                ...prev,
                [db]: { label: "Falha", percent: 100 },
              }));
              appendLog(`Falha ao validar "${fileName}": ${msg}`);
            }
          },
        });

        // Cross-check worker row counts against staging-manifest.json counts
        const countMismatches: string[] = [];
        for (const db of FOUR_DB_TARGET_NAMES) {
          const snap = validatedSnapshots[db];
          if (!snap) continue;
          const dbMismatches = verifySnapshotCountsAgainstManifest(db, snap, result.manifest);
          if (dbMismatches.length > 0) {
            countMismatches.push(...dbMismatches);
            setSlots((prev) => ({
              ...prev,
              [db]: {
                ...prev[db],
                status: "invalid",
                error: dbMismatches.join(" "),
              },
            }));
          }
        }

        // Surface missing SQLite errors inside the matching slot cards
        for (const db of FOUR_DB_TARGET_NAMES) {
          if (!validatedSnapshots[db] && !workerErrors.has(db) && !result.databases[db]) {
            const dbErr = result.errors.find((e) => e.includes(db));
            if (dbErr) {
              setSlots((prev) => ({
                ...prev,
                [db]: {
                  ...prev[db],
                  status: "invalid",
                  error: dbErr,
                },
              }));
            }
          }
        }

        setArtifactCountErrors(countMismatches);
        setArtifactInspection(result);

        if (result.ok && countMismatches.length === 0 && workerErrors.size === 0) {
          const statusMsg = result.manifest.verified
            ? "Artefato ZIP extraído, manifesto verificado e os 4 SQLite validados."
            : "Artefato ZIP extraído e os 4 SQLite validados.";
          setArtifactStatusMessage(sourceSaveWarning ? `${statusMsg} Aviso: ${sourceSaveWarning}` : statusMsg);
          appendLog(statusMsg);
        } else {
          const totalIssues = result.errors.length + countMismatches.length + workerErrors.size;
          const msg = `Artefato ZIP carregado com ${totalIssues} impedimento(s) — envio bloqueado até corrigir.`;
          setArtifactStatusMessage(msg);
          appendLog(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Falha ao ler o arquivo ZIP do artefato.";
        setArtifactStatusMessage(msg);
        setArtifactCountErrors([msg]);
        appendLog(`Erro ao processar artefato ZIP: ${msg}`);
      } finally {
        setArtifactZipBusy(false);
      }
    },
    [isUploading, artifactZipBusy, sendWorkerRequest, appendLog],
  );

  // O ZIP de quatro bancos não é restaurado automaticamente ao abrir esta tela.
  // Assim, o fluxo exclusivo do Catálogo 2 não inicia leitura/validação local
  // dos arquivos de entidades, episódios ou leitura pública. Para retomar o
  // fluxo de quatro bancos, o administrador seleciona explicitamente o ZIP.

  const handleSchemaCheck = useCallback(async () => {
    const snapshots = buildSnapshotsRecord();
    if (!snapshots) return;
    setSchemaCheckLoading(true);
    setVerifyResult(null);
    appendLog("Comparando os schemas e aplicando somente o ajuste necessário no catálogo principal 2; os demais bancos não são acessados...");
    try {
      const result = await requestTursoSchemaCheck(snapshots, getBearerToken);
      setSchemaCheck(result);
      if (result.ok) {
        appendLog("Os 4 schemas são compatíveis. Catálogo: hikari-catalog-principal-2. Pronto para envio em staging.");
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

      // A fresh import performs the live connection preflight on click.
      // Do not require a separate manual preflight just to enable this button.
      if (!useResume) {
        setPreflightLoading(true);
        appendLog("Conferindo conexão real dos quatro bancos antes de iniciar o staging...");
        try {
          const livePreflight = await requestTursoPreflight(getBearerToken);
          setPreflight(livePreflight);
          if (!livePreflight.ok) {
            appendLog(`Staging bloqueado pelo preflight: ${livePreflight.blockers.join(" | ")}`);
            return;
          }
          appendLog("Preflight aprovado. Iniciando staging da nova geração.");
        } catch (err) {
          const message = err instanceof Error ? err.message : "Falha ao conferir os bancos Turso.";
          appendLog(`Staging não iniciado: ${message}`);
          return;
        } finally {
          setPreflightLoading(false);
        }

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

  const handlePublishRemainingThree = useCallback(async () => {
    const snapshots = buildSnapshotsRecord();
    const runId = "turso_ecbdd3e57aa74b7cb319b09eec710dd8";
    if (!snapshots) {
      setRemainingPublishFeedback("Os quatro arquivos SQLite não estão carregados nesta sessão. Nenhuma solicitação foi enviada.");
      return;
    }
    if (!compositeFingerprint) {
      setRemainingPublishFeedback("Aguarde a conferência SHA-256 dos arquivos terminar. Nenhuma solicitação foi enviada.");
      return;
    }
    if (remainingPublishBusy) {
      setRemainingPublishFeedback("A solicitação já está em andamento.");
      return;
    }
    if (!remainingPublishConfirmed) {
      setRemainingPublishFeedback("Marque a confirmação para liberar a publicação parcial.");
      return;
    }
    if (remainingPublishConfirmText.trim() !== THREE_DB_CONFIRMATION_TOKEN) {
      setRemainingPublishFeedback("O código de confirmação não confere. Digite HIKARI_REMAINING_THREE_DBS exatamente.");
      return;
    }

    setRemainingPublishFeedback("Solicitação enviada. Aguardando resposta do servidor; não feche esta página.");
    setRemainingPublishBusy(true);
    appendLog("Iniciando publicação isolada de hikari-entities, hikari-episodes e hikari-public-read. hikari-catalog-principal não será consultado.");
    try {
      const expectedCounts = {
        "hikari-catalog-principal": snapshots["hikari-catalog-principal"].rowCounts,
        "hikari-entities": snapshots["hikari-entities"].rowCounts,
        "hikari-episodes": snapshots["hikari-episodes"].rowCounts,
        "hikari-public-read": snapshots["hikari-public-read"].rowCounts,
      };
      const result = await requestTursoPublishRemainingThree(
        runId,
        compositeFingerprint,
        expectedCounts,
        getBearerToken,
      );
      if (result.ok && result.published) {
        const message = "Publicação concluída nos três bancos restantes. O catálogo principal permaneceu intocado; os backups foram preservados.";
        setRemainingPublishFeedback(message);
        appendLog(message);
      } else {
        const detail = result.blockers.join(" | ") || "Falha sem detalhes retornados.";
        const message = result.rolledBack
          ? "Publicação interrompida; os bancos alterados foram restaurados automaticamente. " + detail
          : "Publicação dos três bancos não concluída. " + detail;
        setRemainingPublishFeedback(message);
        appendLog(message);
      }
    } catch (err) {
      const message = "Falha na solicitação de publicação parcial: " + (err instanceof Error ? err.message : "erro desconhecido");
      setRemainingPublishFeedback(message);
      appendLog(message);
    } finally {
      setRemainingPublishBusy(false);
    }
  }, [
    buildSnapshotsRecord,
    compositeFingerprint,
    remainingPublishBusy,
    remainingPublishConfirmed,
    remainingPublishConfirmText,
    appendLog,
  ]);

  const handleStartCatalogOnlyUpload = useCallback(async () => {
    const snapshot = catalogOnlyFile.snapshot;
    if (!snapshot || catalogOnlyBusy || isUploading) return;
    const sameFingerprint =
      catalogOnlyCheckpoint?.sourceFingerprintSha256 === snapshot.sha256.toLowerCase();
    if (
      sameFingerprint &&
      (catalogOnlyCheckpoint?.state === "staged_verified" || catalogOnlyCheckpoint?.state === "published")
    ) {
      setCatalogOnlyFeedback("Este SQLite já está validado ou publicado. Não é necessário reenviar.");
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setCatalogOnlyBusy(true);
    setIsUploading(true);
    setCatalogOnlyFeedback("Iniciando envio em staging somente para hikari-catalog-principal-2...");
    appendLog("Iniciando fluxo isolado de catálogo. Os outros três bancos não serão consultados.");

    const reader: BatchReaderAdapter = {
      prepareTable: async (db, table) => {
        const response = await sendWorkerRequest({ type: "PREPARE_TABLE_ITERATION", db, table });
        if (response.type !== "TABLE_READY") throw new Error("Falha ao preparar leitura de " + table + ".");
        return { columns: response.columns, totalRows: response.totalRows };
      },
      readNextBatch: async (db, table, batchIndex) => {
        const response = await sendWorkerRequest({
          type: "READ_NEXT_BATCH",
          db,
          table,
          batchIndex,
        });
        if (response.type !== "BATCH_READY") throw new Error("Falha ao ler lote de " + table + ".");
        return {
          columns: response.columns,
          rows: response.rows,
          done: response.done,
          processedRows: response.processedRows,
          totalRows: response.totalRows,
        };
      },
    };

    try {
      const resumeCheckpoint =
        sameFingerprint &&
        catalogOnlyCheckpoint?.state !== "staged_verified" &&
        catalogOnlyCheckpoint?.state !== "published"
          ? catalogOnlyCheckpoint
          : null;
      const result = await runCatalogOnlyUploadWorkflow({
        snapshot,
        reader,
        resumeCheckpoint,
        signal: controller.signal,
        getAuthToken: getBearerToken,
        onProgress: (next) => setCatalogOnlyProgress(next),
        onCheckpointUpdate: (checkpoint) => setCatalogOnlyCheckpoint(checkpoint),
        onSchemaCheck: (result) => setCatalogOnlySchemaCheck(result),
      });
      if (result.ok) {
        const message = "Staging do catálogo validado em hikari-catalog-principal-2. A produção ainda não foi publicada.";
        setCatalogOnlyFeedback(message);
        appendLog(message);
      } else {
        setCatalogOnlyFeedback(result.error ?? "Envio pausado; o checkpoint foi preservado para retomada.");
        appendLog(result.error ?? "Envio de catálogo pausado com segurança.");
      }
    } finally {
      abortControllerRef.current = null;
      setCatalogOnlyBusy(false);
      setIsUploading(false);
    }
  }, [
    catalogOnlyFile.snapshot,
    catalogOnlyBusy,
    isUploading,
    catalogOnlyCheckpoint,
    sendWorkerRequest,
    appendLog,
  ]);

  const handleCheckCatalogOnlyStatus = useCallback(async () => {
    const checkpoint = catalogOnlyCheckpoint;
    if (!checkpoint || catalogOnlyStatusLoading || catalogOnlyBusy || isUploading) return;
    setCatalogOnlyStatusLoading(true);
    setCatalogOnlyFeedback("Consultando somente os recibos remotos de hikari-catalog-principal-2. Nenhuma gravação será feita...");
    try {
      const remote = await requestCatalogOnlyStatus(checkpoint.runId, getBearerToken);
      setCatalogOnlyRemoteStatus(remote);
      const catalog = remote.databases.find((item) => item.db === "hikari-catalog-principal");
      if (!catalog) throw new Error("A consulta não retornou o banco hikari-catalog-principal-2.");
      if (catalog.error) throw new Error(catalog.error);
      if (!catalog.exists) {
        setCatalogOnlyFeedback("A geração desta tentativa não foi encontrada no banco remoto. Nenhum envio foi iniciado.");
        return;
      }
      if (catalog.state === "published") {
        const publishedCheckpoint: CatalogOnlyCheckpoint = {
          ...checkpoint,
          state: "published",
          lastError: null,
          updatedAt: new Date().toISOString(),
        };
        saveCatalogOnlyCheckpoint(publishedCheckpoint);
        setCatalogOnlyCheckpoint(publishedCheckpoint);
        setCatalogOnlyFeedback("O banco remoto confirma: catálogo publicado. A consulta foi somente leitura.");
      } else {
        setCatalogOnlyFeedback("Estado remoto: " + String(catalog.state ?? "desconhecido") + ". Os recibos foram consultados sem reenviar lotes ou publicar novamente.");
      }
      appendLog("Consulta somente leitura concluída para hikari-catalog-principal-2: " + String(catalog.state ?? "sem estado") + ".");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Falha ao consultar o estado remoto do catálogo.";
      setCatalogOnlyFeedback("Consulta de status não concluída: " + message);
      appendLog("Consulta remota do catálogo: " + message);
    } finally {
      setCatalogOnlyStatusLoading(false);
    }
  }, [catalogOnlyCheckpoint, catalogOnlyStatusLoading, catalogOnlyBusy, isUploading, appendLog]);

  const handlePublishCatalogOnly = useCallback(async () => {
    const snapshot = catalogOnlyFile.snapshot;
    const checkpoint = catalogOnlyCheckpoint;
    if (!snapshot || !checkpoint || catalogOnlyBusy || isUploading) return;
    if (
      checkpoint.state !== "staged_verified" ||
      checkpoint.sourceFingerprintSha256 !== snapshot.sha256.toLowerCase()
    ) {
      setCatalogOnlyFeedback("O staging precisa estar validado com este mesmo SQLite antes da publicação.");
      return;
    }
    if (!catalogOnlyPublishConfirmed) {
      setCatalogOnlyFeedback("Marque a confirmação antes de publicar o catálogo.");
      return;
    }
    if (catalogOnlyPublishConfirmText.trim() !== CATALOG_ONLY_CONFIRMATION_TOKEN) {
      setCatalogOnlyFeedback("O código de confirmação do catálogo não confere.");
      return;
    }

    setCatalogOnlyBusy(true);
    setIsUploading(true);
    setCatalogOnlyFeedback("Publicando somente o catálogo no hikari-catalog-principal-2...");
    appendLog("Publicação isolada solicitada: somente hikari-catalog-principal-2.");
    try {
      const publication = await requestCatalogOnlyPublish(
        checkpoint.runId,
        checkpoint.sourceFingerprintSha256,
        snapshot.rowCounts,
        getBearerToken,
      );
      if (!publication.ok || !publication.published) {
        throw new Error(publication.blockers.join(" | ") || "Publicação do catálogo não concluída.");
      }
      const expectedFts5Count = snapshot.fts5RowCount ?? snapshot.rowCounts.catalog_anime ?? 0;
      const verification = await requestCatalogOnlyVerify(
        checkpoint.runId,
        snapshot.rowCounts,
        expectedFts5Count,
        getBearerToken,
      );
      if (!verification.verified) {
        throw new Error(
          verification.blockers.join(" | ") ||
          "A publicação foi executada, mas a verificação final encontrou pendências.",
        );
      }
      const publishedCheckpoint: CatalogOnlyCheckpoint = {
        ...checkpoint,
        state: "published",
        lastError: null,
        updatedAt: new Date().toISOString(),
      };
      saveCatalogOnlyCheckpoint(publishedCheckpoint);
      setCatalogOnlyCheckpoint(publishedCheckpoint);
      const message = "Catálogo publicado e verificado no hikari-catalog-principal-2. Os outros três bancos permaneceram intocados.";
      setCatalogOnlyFeedback(message);
      appendLog(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Falha na publicação do catálogo.";
      setCatalogOnlyFeedback(message);
      appendLog("Publicação isolada do catálogo: " + message);
    } finally {
      setCatalogOnlyBusy(false);
      setIsUploading(false);
    }
  }, [
    catalogOnlyFile.snapshot,
    catalogOnlyCheckpoint,
    catalogOnlyBusy,
    isUploading,
    catalogOnlyPublishConfirmed,
    catalogOnlyPublishConfirmText,
    appendLog,
  ]);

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

  const artifactIntegrityBlocked = Boolean(
    (artifactInspection && !artifactInspection.ok) || artifactCountErrors.length > 0,
  );

  const canStartFresh =
    allFilesValid &&
    !artifactIntegrityBlocked &&
    Boolean(schemaCheck?.ok) &&
    confirmChecked &&
    confirmText.trim() === FOUR_DB_CONFIRMATION_TOKEN &&
    !isUploading &&
    !artifactZipBusy;

  const canResumeNow =
    Boolean(matchingCheckpoint) &&
    Boolean(preflight?.ok) &&
    allFilesValid &&
    !artifactIntegrityBlocked &&
    !isUploading &&
    !artifactZipBusy;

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
                            {slot.db === "hikari-catalog-principal" ? "hikari-catalog-principal-2" : slot.db}
                          </div>
                          <div className="text-xs text-white/55">
                            Recebe{" "}
                            <span className="text-white/80 font-mono">
                              {slot.acceptedFileNames.join(" / ")}
                            </span>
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

        {/* Catálogo isolado: aceita ZIP com catalog.db e nunca carrega os outros três bancos. */}
        <section className="rounded-2xl border border-sky-500/30 bg-sky-500/[0.06] p-5 space-y-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-sky-100">Catálogo principal isolado — hikari-catalog-principal-2</h2>
            <p className="text-xs leading-relaxed text-white/70">
              Selecione o ZIP completo <strong>kitsu-offline-four-db-plan-*.zip</strong> ou um SQLite de catálogo.
              O Admin extrai e valida somente <code>staging-catalog.sqlite</code> do ZIP; os arquivos de entities, episodes e public-read são ignorados.
              Este fluxo não carrega, consulta nem publica os outros três bancos.
            </p>
          </div>
          <label className="block space-y-2">
            <span className="text-xs font-medium text-white/80">Arquivo ZIP ou SQLite do catálogo</span>
            <input
              type="file"
              accept=".zip,.db,.sqlite,.sqlite3"
              disabled={catalogOnlyBusy || isUploading || catalogOnlyFile.status === "validating"}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                void handleCatalogOnlyFileSelected(file);
                event.currentTarget.value = "";
              }}
              className="block w-full text-xs text-white/75 file:mr-3 file:rounded-lg file:border-0 file:bg-sky-500/20 file:px-3 file:py-2 file:text-xs file:font-medium file:text-sky-100 hover:file:bg-sky-500/30 disabled:opacity-50"
            />
          </label>
          {catalogOnlyFile.status !== "empty" && (
            <div className="rounded-lg border border-white/10 bg-black/20 p-3 space-y-1 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-white">{catalogOnlyFile.fileName}</span>
                <span className={catalogOnlyFile.status === "valid" ? "text-emerald-300" : catalogOnlyFile.status === "invalid" ? "text-rose-300" : "text-sky-200"}>
                  {catalogOnlyFile.status === "valid" ? "SQLite validado" : catalogOnlyFile.status === "invalid" ? "Falha na validação" : "Validando localmente..."}
                </span>
              </div>
              {catalogOnlyFile.status === "valid" && catalogOnlyFile.snapshot && (
                <p className="text-white/65">
                  {formatCount(catalogOnlyFile.snapshot.rowCounts.catalog_anime ?? 0)} animes • {formatBytes(catalogOnlyFile.fileSizeBytes)}
                </p>
              )}
              {catalogOnlyFile.error && <p className="text-rose-300">{catalogOnlyFile.error}</p>}
              {catalogOnlyFile.warnings.map((warning, index) => <p key={index} className="text-amber-200/80">{warning}</p>)}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void handleStartCatalogOnlyUpload()}
              disabled={!catalogOnlyFile.snapshot || catalogOnlyBusy || isUploading || catalogOnlyCheckpoint?.state === "staged_verified" || catalogOnlyCheckpoint?.state === "published"}
              className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
            >
              {catalogOnlyBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
              Enviar somente o catálogo para staging
            </button>
          </div>
          {catalogOnlyProgress && (
            <div className="space-y-1">
              <div className="flex justify-between gap-2 text-xs text-white/70">
                <span>{catalogOnlyProgress.message}</span>
                <span>{catalogOnlyProgress.totalRowsAllDbs > 0 ? Math.round((catalogOnlyProgress.uploadedRowsAllDbs / catalogOnlyProgress.totalRowsAllDbs) * 100) : 0}%</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-white/10">
                <div className="h-full bg-sky-400 transition-all" style={{ width: `${catalogOnlyProgress.totalRowsAllDbs > 0 ? Math.round((catalogOnlyProgress.uploadedRowsAllDbs / catalogOnlyProgress.totalRowsAllDbs) * 100) : 0}%` }} />
              </div>
            </div>
          )}
          {catalogOnlyCheckpoint?.state === "staged_verified" && catalogOnlyFile.snapshot && (
            <div className="space-y-3 rounded-lg border border-amber-400/25 bg-amber-400/[0.06] p-3">
              <p className="text-xs text-amber-100">Staging validado. A produção ainda não foi alterada. A publicação afeta somente hikari-catalog-principal-2.</p>
              <div className="flex flex-col gap-2 rounded-lg border border-sky-400/20 bg-sky-400/[0.05] p-3">
                <p className="text-xs text-sky-100">Após um erro 524, consulte primeiro o estado remoto. Esta consulta lê apenas a geração e os recibos do catálogo 2; não envia lotes nem altera tabelas.</p>
                <button type="button" onClick={() => void handleCheckCatalogOnlyStatus()} disabled={catalogOnlyStatusLoading || catalogOnlyBusy || isUploading} className="inline-flex items-center justify-center gap-2 rounded-lg border border-sky-300/30 bg-sky-400/10 px-4 py-2 text-xs font-semibold text-sky-100 disabled:opacity-40">
                  {catalogOnlyStatusLoading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                  Consultar publicação (somente leitura)
                </button>
                {catalogOnlyRemoteStatus && (
                  <div className="space-y-1 text-[11px] text-white/75">
                    <p>Geração: <code>{catalogOnlyRemoteStatus.runId}</code></p>
                    {catalogOnlyRemoteStatus.databases.filter((item) => item.db === "hikari-catalog-principal").map((item) => (
                      <div key={item.db}>
                        <p>Destino: hikari-catalog-principal-2 • Encontrada: {item.exists ? "sim" : "não"} • Estado: {item.state ?? "indisponível"}</p>
                        {Object.entries(item.committedBatchesByTable).map(([table, receipt]) => (
                          <p key={table}>{table}: {formatCount(receipt.confirmedRows)} linhas confirmadas em {formatCount(receipt.batchCount)} lotes</p>
                        ))}
                        {item.error && <p className="text-rose-200">{item.error}</p>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <label className="flex items-start gap-2 text-xs text-white/80">
                <input type="checkbox" checked={catalogOnlyPublishConfirmed} disabled={catalogOnlyBusy || isUploading} onChange={(event) => setCatalogOnlyPublishConfirmed(event.target.checked)} className="mt-0.5" />
                Confirmo publicar somente o catálogo principal 2.
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input type="text" value={catalogOnlyPublishConfirmText} disabled={catalogOnlyBusy || isUploading} onChange={(event) => setCatalogOnlyPublishConfirmText(event.target.value)} placeholder={CATALOG_ONLY_CONFIRMATION_TOKEN} className="min-w-0 flex-1 rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-xs font-mono text-white" />
                <button type="button" onClick={() => void handlePublishCatalogOnly()} disabled={catalogOnlyBusy || isUploading || !catalogOnlyPublishConfirmed || catalogOnlyPublishConfirmText.trim() !== CATALOG_ONLY_CONFIRMATION_TOKEN} className="inline-flex items-center justify-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-black disabled:opacity-40">
                  <Upload className="size-3.5" /> Publicar somente o catálogo
                </button>
              </div>
            </div>
          )}
          {catalogOnlyFeedback && <p role="status" aria-live="polite" className="text-xs text-sky-100/90">{catalogOnlyFeedback}</p>}
          {catalogOnlySchemaCheck && !catalogOnlySchemaCheck.ok && (
            <div className="space-y-2 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] p-3">
              <p className="text-xs font-semibold text-rose-200">Detalhes da divergência do schema</p>
              {catalogOnlySchemaCheck.results.map((result) => (
                <div key={result.db} className="space-y-2">
                  {result.changedDetails?.map((detail) => (
                    <details key={detail.object} open className="rounded border border-white/10 bg-black/25 p-2">
                      <summary className="cursor-pointer text-xs font-medium text-amber-200">{detail.object} — SQL do SQLite e do Turso</summary>
                      <textarea
                        readOnly
                        rows={12}
                        spellCheck={false}
                        value={detail.comparisonText || [
                          "ESPERADO NO SQLITE",
                          detail.expectedSql || "(SQL esperado não recebido)",
                          "",
                          "ENCONTRADO NO TURSO",
                          detail.actualSql || "(SQL remoto não recebido)",
                        ].join("\n")}
                        className="mt-2 w-full rounded-md border border-white/10 bg-black/40 p-2 font-mono text-[11px] leading-relaxed text-white/85 whitespace-pre overflow-auto"
                      />
                    </details>
                  ))}
                  {result.error && <p className="text-xs text-rose-200">{result.error}</p>}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Step 2: Artifact ZIP or Individual SQLite Files */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <span className="inline-flex size-6 items-center justify-center rounded-lg bg-white/10 text-xs font-bold">
                2
              </span>
              Carregar ZIP somente do Catálogo principal 2
            </h2>
            <span className="text-xs text-white/55">
              Somente hikari-catalog-principal-2 • Validação local no navegador
            </span>
          </div>

          {/* Complete GitHub Actions Artifact ZIP Card */}
          <div
            className={`rounded-xl border bg-gradient-to-br from-[#141021] to-[#0d0b14] p-5 space-y-4 ${
              artifactIntegrityBlocked
                ? "border-rose-500/40"
                : artifactInspection?.manifest.verified
                  ? "border-emerald-500/35"
                  : "border-[#a855f7]/30"
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <FileArchive className="size-4 text-[#c084fc] shrink-0" />
                  <span>ZIP do Catálogo principal 2</span>
                </div>
                <p className="text-xs text-white/60 leading-relaxed max-w-2xl">
                  Envie diretamente o ZIP <code className="text-white/85">kitsu-offline-four-db-plan-*.zip</code>.
                  Este campo processa <strong className="text-sky-200">somente</strong> o banco
                  <code className="text-white/80"> staging-catalog.sqlite</code> para o destino
                  <code className="text-white/80"> hikari-catalog-principal-2</code>. Os arquivos
                  de entidades, episódios e leitura pública são ignorados: não são extraídos,
                  validados nem enviados. Não é necessário renomear o ZIP ou os arquivos internos.
                </p>
              </div>
              {artifactZipBusy && (
                <Loader2 className="size-5 animate-spin text-[#c084fc] shrink-0" />
              )}
              {!artifactZipBusy && artifactInspection?.manifest.verified && !artifactIntegrityBlocked && (
                <CheckCircle2 className="size-5 text-emerald-400 shrink-0" />
              )}
              {!artifactZipBusy && artifactIntegrityBlocked && (
                <XCircle className="size-5 text-rose-400 shrink-0" />
              )}
            </div>

            <label className="block">
              <span className="sr-only">Selecionar ZIP somente do Catálogo principal 2</span>
              <input
                type="file"
                accept=".zip,application/zip"
                disabled={isUploading || catalogOnlyBusy}
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  void handleCatalogOnlyFileSelected(file);
                  e.target.value = "";
                }}
                className="block w-full text-xs text-white/75 file:mr-3 file:rounded-lg file:border-0 file:bg-[#7c3aed] file:px-3.5 file:py-2 file:text-xs file:font-semibold file:text-white hover:file:bg-[#6d28d9] file:cursor-pointer disabled:opacity-50"
              />
            </label>

            {catalogOnlyFeedback && (
              <div className="text-xs text-white/75 flex items-center gap-2">
                {catalogOnlyFile.status === "validating" && <Loader2 className="size-3.5 animate-spin text-sky-300" />}
                <span>{catalogOnlyFeedback}</span>
              </div>
            )}

            {(artifactZipBusy || artifactInspection) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-[11px]">
                {FOUR_DB_SLOTS.map((slot) => {
                  const dp = artifactDbProgress[slot.db];
                  const dbCheck = artifactInspection?.manifest.databaseChecks.find(
                    (c) => c.db === slot.db,
                  );
                  const pct = dp?.percent ?? (dbCheck?.ok ? 100 : 0);
                  const ok = dbCheck ? dbCheck.ok : slots[slot.db].status === "valid";
                  const failed =
                    (dbCheck && !dbCheck.ok) || slots[slot.db].status === "invalid";
                  return (
                    <div
                      key={slot.db}
                      className="rounded-lg bg-black/30 border border-white/10 p-2.5 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono">
                        <span className="text-white/85 truncate">{slot.db === "hikari-catalog-principal" ? "hikari-catalog-principal-2" : slot.db}</span>
                        <span
                          className={
                            failed
                              ? "text-rose-400"
                              : ok
                                ? "text-emerald-400"
                                : "text-[#c084fc]"
                          }
                        >
                          {dp?.label ?? (ok ? "OK" : failed ? "Erro" : "Aguardando")}
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                        <div
                          className={`h-full transition-all duration-200 ${
                            failed
                              ? "bg-rose-500"
                              : ok
                                ? "bg-emerald-500"
                                : "bg-[#c084fc]"
                          }`}
                          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {artifactInspection && (
              <div className="rounded-lg border border-white/10 bg-black/25 p-3.5 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-white">
                    {artifactInspection.artifactFileName} ({formatBytes(artifactInspection.artifactSizeBytes)})
                  </span>
                  <span
                    className={`font-medium ${
                      artifactInspection.manifest.verified && !artifactIntegrityBlocked
                        ? "text-emerald-400"
                        : artifactInspection.manifest.found
                          ? "text-rose-400"
                          : "text-amber-300"
                    }`}
                  >
                    {artifactInspection.manifest.verified && !artifactIntegrityBlocked
                      ? "Manifesto verificado"
                      : artifactInspection.manifest.found
                        ? "Manifesto com divergência"
                        : "Manifesto ausente no ZIP"}
                  </span>
                </div>

                {artifactInspection.manifest.sourceFingerprintSha256 && (
                  <div className="font-mono text-[11px] text-white/55 truncate">
                    Fingerprint: {artifactInspection.manifest.sourceFingerprintSha256}
                  </div>
                )}

                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-white/65">
                  {artifactInspection.manifest.checkpoint && (
                    <span>
                      Checkpoint:{" "}
                      <strong
                        className={
                          artifactInspection.manifest.checkpoint.verified
                            ? "text-emerald-400"
                            : "text-amber-300"
                        }
                      >
                        {artifactInspection.manifest.checkpoint.runId} (
                        {artifactInspection.manifest.checkpoint.verified
                          ? "SHA-256 OK"
                          : artifactInspection.manifest.checkpoint.presentInZip
                            ? "divergente"
                            : "ausente no ZIP"}
                        )
                      </strong>
                    </span>
                  )}
                  {artifactInspection.manifest.fts5 && (
                    <span>
                      FTS5 manifesto:{" "}
                      <strong
                        className={
                          artifactInspection.manifest.fts5.integrityCheck === "ok" &&
                          artifactInspection.manifest.fts5.triggersExactMatch
                            ? "text-emerald-400"
                            : "text-rose-400"
                        }
                      >
                        {artifactInspection.manifest.fts5.integrityCheck} (
                        {formatCount(artifactInspection.manifest.fts5.indexedRows)}/
                        {formatCount(artifactInspection.manifest.fts5.expectedRows)})
                      </strong>
                    </span>
                  )}
                  {artifactInspection.manifest.companionFiles.length > 0 && (
                    <span>
                      Metadados detectados:{" "}
                      <strong className="text-white/85">
                        {artifactInspection.manifest.companionFiles.length}
                      </strong>
                    </span>
                  )}
                </div>

                {artifactInspection.warnings.map((w, i) => (
                  <div key={i} className="text-amber-300 flex items-start gap-1.5 text-[11px]">
                    <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                    <span>{w}</span>
                  </div>
                ))}

                {[...artifactInspection.errors, ...artifactCountErrors].map((e, i) => (
                  <div key={i} className="text-rose-300 flex items-start gap-1.5 text-[11px]">
                    <XCircle className="size-3.5 shrink-0 mt-0.5" />
                    <span>{e}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="text-xs text-white/45 pt-1">
            Ou selecione os quatro arquivos SQLite individualmente (aceita{" "}
            <code className="text-white/65">*.db</code> ou{" "}
            <code className="text-white/65">staging-*.sqlite</code> sem renomear):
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
                        {slot.expectedFileName} → {slot.db === "hikari-catalog-principal" ? "hikari-catalog-principal-2" : slot.db}
                      </div>
                      <p className="text-[11px] font-mono text-white/45 mt-0.5">
                        Aceita: {slot.acceptedFileNames.join(" • ")}
                      </p>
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
                      accept={slot.db === "hikari-catalog-principal" ? ".zip,.db,.sqlite,.sqlite3" : ".db,.sqlite,.sqlite3"}
                      disabled={isUploading || artifactZipBusy || state.status === "validating"}
                      onChange={(e) => {
                        const file = e.target.files?.[0] ?? null;
                        if (slot.db === "hikari-catalog-principal" && file?.name.toLowerCase().endsWith(".zip")) {
                          void handleCatalogOnlyFileSelected(file);
                        } else {
                          void handleFileSelected(slot.db, file);
                        }
                        e.currentTarget.value = "";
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
              Compatibilidade dos schemas
            </h2>
            <button
              type="button"
              onClick={() => void handleSchemaCheck()}
              disabled={!allFilesValid || artifactIntegrityBlocked || schemaCheckLoading || isUploading || artifactZipBusy}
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
                        {r.changedDetails?.map((detail) => (
                          <details key={detail.object} className="rounded border border-white/10 bg-black/20 p-2 mt-2">
                            <summary className="cursor-pointer text-amber-200">{detail.object} — SQL de origem e Turso</summary>
                            <div className="mt-2">
                              <textarea
                                readOnly
                                rows={10}
                                spellCheck={false}
                                value={detail.comparisonText || [
                                  "ESPERADO NO SQLITE",
                                  detail.expectedSql || "(SQL esperado não recebido)",
                                  "",
                                  "ENCONTRADO NO TURSO",
                                  detail.actualSql || "(SQL remoto não recebido)",
                                ].join("\n")}
                                className="w-full rounded-md border border-white/10 bg-black/40 p-2 font-mono text-[11px] leading-relaxed text-white/85 whitespace-pre overflow-auto"
                              />
                            </div>
                          </details>
                        ))}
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

        {!matchingCheckpoint && allFilesValid && compositeFingerprint && !artifactIntegrityBlocked && (
          <section className="rounded-xl border border-sky-500/30 bg-sky-500/5 p-5 space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-sky-200">Recuperar geração existente pelo Turso</h3>
              <p className="text-xs text-white/70 leading-relaxed">
                Consulta somente os recibos da geração já iniciada e compara o fingerprint dos quatro SQLite.
                Não cria geração, não envia lotes, não limpa staging e não publica dados.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleRecoverKnownGeneration()}
              disabled={remoteRecoveryBusy || isUploading || artifactZipBusy}
              className="inline-flex items-center gap-2 rounded-lg border border-sky-400/40 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-100 hover:bg-sky-500/25 disabled:opacity-50 transition"
            >
              {remoteRecoveryBusy ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
              Recuperar geração existente (somente leitura)
            </button>
          </section>
        )}

        {allFilesValid && compositeFingerprint && !artifactIntegrityBlocked && (
          <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-5 space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-amber-200">Publicação parcial — três bancos restantes</h3>
              <p className="text-xs text-white/75 leading-relaxed">
                Reutiliza a geração existente <code>turso_ecbdd3e57aa74b7cb319b09eec710dd8</code>.
                Publica somente <code>hikari-entities</code>, <code>hikari-episodes</code> e
                <code>hikari-public-read</code> (por último). Não consulta, valida, grava nem faz backup
                de <code>hikari-catalog-principal</code>. Não reenvia arquivos nem recria staging.
                O catálogo permanecerá na geração anterior até a correção separada.
              </p>
            </div>
            <label className="flex items-start gap-2.5 text-xs text-white/80 cursor-pointer">
              <input
                type="checkbox"
                checked={remainingPublishConfirmed}
                disabled={remainingPublishBusy || isUploading}
                onChange={(e) => setRemainingPublishConfirmed(e.target.checked)}
                className="mt-0.5 rounded border-white/25 bg-black/40"
              />
              <span>Confirmo publicar somente os três bancos restantes, preservando staging e backups existentes.</span>
            </label>
            <div className="flex flex-col sm:flex-row gap-3 sm:items-center">
              <input
                type="text"
                value={remainingPublishConfirmText}
                disabled={remainingPublishBusy || isUploading}
                onChange={(e) => setRemainingPublishConfirmText(e.target.value)}
                placeholder={THREE_DB_CONFIRMATION_TOKEN}
                className="flex-1 rounded-xl border border-white/15 bg-black/40 px-3.5 py-2.5 text-xs sm:text-sm font-mono text-white placeholder:text-white/30 focus:outline-none focus:border-amber-400/60"
              />
              <button
                type="button"
                onClick={() => void handlePublishRemainingThree()}
                disabled={remainingPublishBusy || isUploading}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-amber-500 px-4 py-2.5 text-xs font-semibold text-black hover:bg-amber-400 disabled:opacity-45 disabled:cursor-not-allowed transition"
              >
                {remainingPublishBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                Publicar os três bancos restantes
              </button>
            </div>
            <p role="status" aria-live="polite" className="text-xs text-amber-100/90">
              {remainingPublishFeedback ??
                (remainingPublishBusy
                  ? "Publicação em andamento..."
                  : !remainingPublishConfirmed
                    ? "Marque a confirmação acima para habilitar o botão."
                    : remainingPublishConfirmText.trim() !== THREE_DB_CONFIRMATION_TOKEN
                      ? "Digite o código de confirmação exatamente como exibido."
                      : "Confirmação pronta. Toque em Publicar os três bancos restantes.")}
            </p>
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
                          {slot.db === "hikari-catalog-principal" ? "hikari-catalog-principal-2" : slot.db}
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
