import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Database,
  FileCheck2,
  FileJson,
  HardDriveDownload,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Upload,
  X,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getBearerToken } from "@/lib/auth/client";
import {
  StudioPageHeader,
  StudioPanel,
  StudioStatStrip,
} from "@/components/admin/studio-ui";

export const Route = createFileRoute("/admin/backup")({
  component: AdminBackupPage,
});

interface PreviewResult {
  valid: boolean;
  format?: string;
  counts: {
    totalRecords?: number;
    validCount?: number;
    invalidCount?: number;
    animes: number;
    seasons: number;
    episodes: number;
    settings: number;
    newAnimesCount?: number;
    existingAnimesCount?: number;
    statusChangesCount?: number;
    ambiguousCount?: number;
  };
  details?: {
    newAnimes: Array<{ id: string; title: string }>;
    existingAnimes: Array<{ id: string; title: string }>;
    statusChanges: Array<{ id: string; title: string; oldStatus: string | null; newStatus: string | null }>;
    ambiguousRecords: Array<{ id: string; title: string; reason: string }>;
    invalidRecords?: Array<{ index: number; id: string; title: string; reason: string }>;
  };
  version: string;
  exportedAt: string | null;
}

interface MetadataRecoveryPreviewResult {
  valid: boolean;
  dryRun: boolean;
  format?: string;
  counts: {
    totalRecords: number;
    validCount: number;
    invalidCount: number;
    matchedCount: number;
    toRecoverCount: number;
    alreadyCompleteCount: number;
    unmatchedCount: number;
    ambiguousCount: number;
    fieldsSummary: {
      genres: number;
      tags: number;
      status: number;
      characters: number;
      voiceActors: number;
      staff: number;
      studios: number;
      companies: number;
      aliases: number;
      otherMetadata: number;
    };
  };
  details: {
    recoverableAnimes: Array<{
      id: string;
      backupId: string;
      title: string;
      matchedBy: string;
      fieldsToRestore: string[];
      statusTransition?: { from: string | null; to: string } | null;
    }>;
    unmatchedRecords: Array<{
      id: string;
      title: string;
      reason: string;
    }>;
    ambiguousRecords: Array<{
      id: string;
      title: string;
      reason: string;
    }>;
    invalidRecords: Array<{
      index: number;
      id: string;
      title: string;
      reason: string;
    }>;
  };
  version: string;
  exportedAt: string | null;
}

function AdminBackupPage() {
  const [isExporting, setIsExporting] = useState<string | null>(null);

  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [fileContent, setFileContent] = useState<unknown | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);

  const [recoveryFile, setRecoveryFile] = useState<File | null>(null);
  const [recoveryContent, setRecoveryContent] = useState<unknown | null>(null);
  const [isValidatingRecovery, setIsValidatingRecovery] = useState(false);
  const [recoveryPreview, setRecoveryPreview] = useState<MetadataRecoveryPreviewResult | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);
  const [recoveryConfirmOpen, setRecoveryConfirmOpen] = useState(false);

  const handleExport = async (type: "catalog" | "settings" | "full") => {
    if (isExporting) return;
    setIsExporting(type);

    try {
      const token = getBearerToken();
      const res = await fetch(`/api/admin/backup?type=${type}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        throw new Error(errJson?.error || "Falha ao gerar exportação.");
      }

      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      let filename = `hikari-${type}-backup.json`;
      const match = disposition.match(/filename="?([^"]+)"?/);
      if (match?.[1]) {
        filename = match[1];
      }

      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);

      toast.success(`Download de "${filename}" iniciado!`);
    } catch (err) {
      console.error("[admin.backup] Erro de exportação:", err);
      toast.error(
        err instanceof Error ? err.message : "Erro ao exportar dados.",
      );
    } finally {
      setIsExporting(null);
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadedFile(file);
    setPreviewResult(null);
    setIsValidating(true);

    try {
      const text = await file.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error("O arquivo selecionado não contém um JSON válido.");
      }

      setFileContent(json);

      const token = getBearerToken();
      const res = await fetch("/api/admin/backup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: "preview",
          content: json,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.valid) {
        throw new Error(data?.error || "Estrutura do arquivo de backup inválida.");
      }

      setPreviewResult(data);
      toast.success("Arquivo de backup validado com sucesso!");
    } catch (err) {
      setUploadedFile(null);
      setFileContent(null);
      toast.error(
        err instanceof Error ? err.message : "Erro ao processar arquivo.",
      );
    } finally {
      setIsValidating(false);
      e.target.value = "";
    }
  };

  const handleExecuteImport = async () => {
    if (!fileContent || isImporting) return;
    setIsImporting(true);

    try {
      const token = getBearerToken();
      const res = await fetch("/api/admin/backup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: "import",
          confirmed: true,
          content: fileContent,
        }),
      });

      const resJson = await res.json();

      if (!res.ok) {
        throw new Error(resJson?.error || "Falha na importação.");
      }

      toast.success(
        resJson.message || "Dados importados com sucesso no PostgreSQL!",
      );
      setConfirmModalOpen(false);
      setUploadedFile(null);
      setFileContent(null);
      setPreviewResult(null);
    } catch (err) {
      console.error("[admin.backup] Erro na importação:", err);
      toast.error(
        err instanceof Error ? err.message : "Erro ao importar dados.",
      );
    } finally {
      setIsImporting(false);
    }
  };

  const handleRecoveryFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setRecoveryFile(file);
    setRecoveryPreview(null);
    setIsValidatingRecovery(true);

    try {
      const text = await file.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error("O arquivo selecionado não contém um JSON válido.");
      }

      setRecoveryContent(json);

      const token = getBearerToken();
      const res = await fetch("/api/admin/backup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: "recover_metadata_preview",
          content: json,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.valid) {
        throw new Error(data?.error || "Estrutura do backup inválida para restauração de metadados.");
      }

      setRecoveryPreview(data);
      toast.success("Prévia da restauração seletiva de metadados gerada (dry-run)!");
    } catch (err) {
      setRecoveryFile(null);
      setRecoveryContent(null);
      toast.error(
        err instanceof Error ? err.message : "Erro ao analisar backup para restauração.",
      );
    } finally {
      setIsValidatingRecovery(false);
      e.target.value = "";
    }
  };

  const handleExecuteMetadataRecovery = async () => {
    if (!recoveryContent || isRecovering) return;
    setIsRecovering(true);

    try {
      const token = getBearerToken();
      const res = await fetch("/api/admin/backup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: "recover_metadata",
          confirmed: true,
          content: recoveryContent,
        }),
      });

      const resJson = await res.json();
      if (!res.ok) {
        throw new Error(resJson?.error || "Falha na restauração seletiva de metadados.");
      }

      toast.success(
        resJson.message || "Metadados ausentes restaurados com sucesso!",
      );
      setRecoveryConfirmOpen(false);
      setRecoveryFile(null);
      setRecoveryContent(null);
      setRecoveryPreview(null);
    } catch (err) {
      console.error("[admin.backup] Erro na restauração de metadados:", err);
      toast.error(
        err instanceof Error ? err.message : "Erro ao restaurar metadados.",
      );
    } finally {
      setIsRecovering(false);
    }
  };

  return (
    <div className="studio-enter space-y-6">
      <StudioPageHeader
        kicker="Sistema & Infra"
        title="Backup e Dados"
        description="Exporte o catálogo editorial e as preferências do sistema em JSON, ou restaure dados com validação prévia (dry-run) e confirmação obrigatória."
        backTo="/admin"
        backLabel="Voltar à Central"
        status={<span className="studio-mono font-semibold text-violet-300">PostgreSQL</span>}
      />

      {/* Escopo & Segurança */}
      <StudioPanel
        title="Escopo e Garantias de Isolamento dos Backups"
        description="O módulo de backup opera estritamente sobre o catálogo editorial e as preferências globais."
        icon={<Shield className="size-4" />}
      >
        <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
          <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-950/20 p-3.5 text-emerald-200">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" />
            <div>
              <strong className="text-white">Incluído no Backup:</strong>
              <p className="mt-0.5 text-[11px] leading-relaxed text-emerald-200/80">
                Catálogo de Animes, Temporadas, Episódios, Players de Vídeo e Configurações Globais (admin_settings).
              </p>
            </div>
          </div>

          <div className="flex items-start gap-2.5 rounded-xl border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] p-3.5 text-violet-200">
            <Lock className="mt-0.5 size-4 shrink-0 text-violet-300" />
            <div>
              <strong className="text-white">Preservado &amp; Seguro:</strong>
              <p className="mt-0.5 text-[11px] leading-relaxed text-violet-200/80">
                Contas de usuários, credenciais, sessões, favoritos, histórico e comentários permanecem 100% intocados.
              </p>
            </div>
          </div>
        </div>
      </StudioPanel>

      {/* Seção 1: Exportação de Dados */}
      <StudioPanel
        title="Exportação de Dados (Download JSON)"
        description="Gere arquivos JSON estruturados para salvaguarda externa ou replicação."
        icon={<ArrowDownToLine className="size-4" />}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="flex flex-col justify-between space-y-4 rounded-xl border border-[var(--studio-line)] bg-[var(--studio-panel-alt)] p-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Layers className="size-4 text-violet-300" />
                <span>Catálogo Completo</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--color-muted)]">
                Todos os animes, temporadas cadastradas e episódios com players configurados em formato hierárquico.
              </p>
            </div>

            <Button
              size="sm"
              onClick={() => void handleExport("catalog")}
              disabled={isExporting !== null}
              className="h-9 w-full border border-[var(--studio-line)] bg-[var(--studio-panel)] text-xs font-semibold text-white hover:bg-white/10"
            >
              {isExporting === "catalog" ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <FileJson className="mr-1.5 size-3.5 text-violet-300" />
              )}
              Exportar Catálogo
            </Button>
          </div>

          <div className="flex flex-col justify-between space-y-4 rounded-xl border border-[var(--studio-line)] bg-[var(--studio-panel-alt)] p-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <SlidersHorizontal className="size-4 text-sky-300" />
                <span>Configurações Globais</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--color-muted)]">
                Todas as chaves da tabela admin_settings (nome, slogan, avisos, preferências de reprodução e módulos).
              </p>
            </div>

            <Button
              size="sm"
              onClick={() => void handleExport("settings")}
              disabled={isExporting !== null}
              className="h-9 w-full border border-[var(--studio-line)] bg-[var(--studio-panel)] text-xs font-semibold text-white hover:bg-white/10"
            >
              {isExporting === "settings" ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <FileJson className="mr-1.5 size-3.5 text-sky-300" />
              )}
              Exportar Configurações
            </Button>
          </div>

          <div className="flex flex-col justify-between space-y-4 rounded-xl border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] p-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-violet-200">
                <HardDriveDownload className="size-4 text-violet-300" />
                <span>Backup Unificado (Full)</span>
              </div>
              <p className="text-[11px] leading-relaxed text-violet-200/80">
                Pacote unificado contendo todo o catálogo e as configurações gerais em um único arquivo de restauração.
              </p>
            </div>

            <Button
              size="sm"
              onClick={() => void handleExport("full")}
              disabled={isExporting !== null}
              className="h-9 w-full bg-violet-600 text-xs font-semibold text-white hover:bg-violet-500"
            >
              {isExporting === "full" ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <ArrowDownToLine className="mr-1.5 size-3.5" />
              )}
              Baixar Backup Completo
            </Button>
          </div>
        </div>
      </StudioPanel>

      {/* Seção 2: Importação de Dados */}
      <StudioPanel
        title="Importação & Restauração de Dados"
        description="Restaure backups com validação de esquema em tempo real antes de qualquer gravação."
        icon={<ArrowUpFromLine className="size-4" />}
        bodyClassName="space-y-5"
      >
        <div className="rounded-xl border-2 border-dashed border-[var(--studio-line-strong)] bg-[var(--studio-panel-alt)] p-6 text-center transition-colors hover:border-[var(--studio-accent-border)]">
          <input
            type="file"
            id="backup-upload-input"
            accept=".json,application/json"
            onChange={(e) => void handleFileSelect(e)}
            className="hidden"
          />

          <label
            htmlFor="backup-upload-input"
            className="flex cursor-pointer flex-col items-center justify-center space-y-2.5"
          >
            <div className="grid size-12 place-items-center rounded-xl border border-[var(--studio-line)] bg-[var(--studio-panel)] text-violet-300">
              <Upload className="size-6" />
            </div>

            <div>
              <p className="text-xs font-semibold text-white">
                Clique aqui para selecionar o arquivo de backup (.json)
              </p>
              <p className="mt-0.5 text-[11px] text-[var(--color-subtle)]">
                Suporta array JSON (Hikari AniList), exportações de catálogo, configurações ou backup unificado do Hikari
              </p>
            </div>
          </label>
        </div>

        {isValidating && (
          <div className="flex items-center justify-center gap-2 p-4 text-xs text-violet-300">
            <Loader2 className="size-4 animate-spin" />
            <span>Validando estrutura do arquivo de backup (dry-run)...</span>
          </div>
        )}

        {previewResult && uploadedFile && (() => {
          const validCount = previewResult.counts.validCount ?? previewResult.counts.animes;
          const invalidCount = previewResult.counts.invalidCount ?? 0;
          const canProceed = validCount > 0 || previewResult.counts.settings > 0;
          return (
            <div className="space-y-4 rounded-xl border border-emerald-500/35 bg-emerald-950/15 p-4">
              <div className="flex items-center justify-between border-b border-emerald-500/20 pb-3">
                <div className="flex min-w-0 items-center gap-2 text-emerald-300">
                  <FileCheck2 className="size-4 shrink-0" />
                  <span className="truncate text-xs font-semibold">
                    Prévia (Dry-Run): {uploadedFile.name}
                  </span>
                  <span className="studio-mono shrink-0 text-[10px] text-emerald-400/80">
                    ({(uploadedFile.size / 1024).toFixed(1)} KB)
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setUploadedFile(null);
                    setFileContent(null);
                    setPreviewResult(null);
                  }}
                  className="text-emerald-400/80 hover:text-white"
                  aria-label="Descartar arquivo selecionado"
                >
                  <X className="size-4" />
                </button>
              </div>

              <StudioStatStrip
                columns={4}
                items={[
                  {
                    label: "Registros Válidos",
                    value: validCount.toLocaleString("pt-BR"),
                  },
                  {
                    label: "Temporadas",
                    value: previewResult.counts.seasons.toLocaleString("pt-BR"),
                  },
                  {
                    label: "Episódios & Players",
                    value: previewResult.counts.episodes.toLocaleString("pt-BR"),
                  },
                  {
                    label: "Configurações",
                    value: previewResult.counts.settings.toLocaleString("pt-BR"),
                  },
                ]}
              />

              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 lg:grid-cols-6 pt-2 border-t border-emerald-500/20">
                <div className="rounded-lg bg-emerald-950/30 p-2 text-center">
                  <div className="text-[10px] text-emerald-300/80">Válidos</div>
                  <div className="font-bold text-emerald-300">{validCount}</div>
                </div>
                <div className="rounded-lg bg-emerald-950/30 p-2 text-center">
                  <div className="text-[10px] text-emerald-300/80">Inválidos</div>
                  <div className={`font-bold ${invalidCount > 0 ? "text-rose-400" : "text-white"}`}>
                    {invalidCount}
                  </div>
                </div>
                <div className="rounded-lg bg-emerald-950/30 p-2 text-center">
                  <div className="text-[10px] text-emerald-300/80">Novos</div>
                  <div className="font-bold text-white">{previewResult.counts.newAnimesCount ?? 0}</div>
                </div>
                <div className="rounded-lg bg-emerald-950/30 p-2 text-center">
                  <div className="text-[10px] text-emerald-300/80">Existentes</div>
                  <div className="font-bold text-white">{previewResult.counts.existingAnimesCount ?? 0}</div>
                </div>
                <div className="rounded-lg bg-emerald-950/30 p-2 text-center">
                  <div className="text-[10px] text-emerald-300/80">Alterações de Status</div>
                  <div className="font-bold text-violet-300">{previewResult.counts.statusChangesCount ?? 0}</div>
                </div>
                <div className="rounded-lg bg-emerald-950/30 p-2 text-center">
                  <div className="text-[10px] text-emerald-300/80">Ignorados (Ambiguidade)</div>
                  <div className="font-bold text-amber-300">{previewResult.counts.ambiguousCount ?? 0}</div>
                </div>
              </div>

              {previewResult.details?.invalidRecords && previewResult.details.invalidRecords.length > 0 && (
                <div className="rounded-lg bg-rose-950/25 p-3 text-xs space-y-1 border border-rose-500/30">
                  <div className="font-semibold text-rose-300">
                    Registros Inválidos Ignorados ({previewResult.details.invalidRecords.length}):
                  </div>
                  <ul className="space-y-1 text-rose-200/80 text-[11px] max-h-28 overflow-y-auto">
                    {previewResult.details.invalidRecords.map((ir, i) => (
                      <li key={i} className="flex justify-between gap-2 items-center">
                        <span className="truncate font-medium text-white">
                          [{ir.index + 1}] {ir.title} ({ir.id})
                        </span>
                        <span className="studio-mono shrink-0 text-[10px] text-rose-300">{ir.reason}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {previewResult.details?.statusChanges && previewResult.details.statusChanges.length > 0 && (
                <div className="rounded-lg bg-surface/80 p-3 text-xs space-y-1 border border-violet-500/20">
                  <div className="font-semibold text-violet-300">Alterações de Status Identificadas:</div>
                  <ul className="space-y-1 text-muted text-[11px] max-h-32 overflow-y-auto">
                    {previewResult.details.statusChanges.map((sc, i) => (
                      <li key={i} className="flex justify-between items-center">
                        <span className="truncate pr-2 font-medium text-white">{sc.title}</span>
                        <span className="studio-mono shrink-0 text-violet-300">
                          {sc.oldStatus || "N/A"} → <strong className="text-emerald-400">{sc.newStatus}</strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {previewResult.details?.ambiguousRecords && previewResult.details.ambiguousRecords.length > 0 && (
                <div className="rounded-lg bg-amber-950/20 p-3 text-xs space-y-1 border border-amber-500/30">
                  <div className="font-semibold text-amber-300">Registros Ignorados por Ambiguidade ou Conflito:</div>
                  <ul className="space-y-1 text-amber-200/80 text-[11px] max-h-24 overflow-y-auto">
                    {previewResult.details.ambiguousRecords.map((ar, i) => (
                      <li key={i} className="flex justify-between items-center">
                        <span className="truncate pr-2">{ar.title}</span>
                        <span className="studio-mono shrink-0 text-[10px] text-amber-400">{ar.reason}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <p className="text-[11px] text-emerald-200/80">
                  {canProceed
                    ? invalidCount > 0
                      ? `Validação concluída: ${validCount} registro(s) válido(s) prontos para importação e ${invalidCount} inválido(s) serão ignorados.`
                      : "A validação prévia foi concluída sem conflitos estruturais."
                    : "Nenhum registro válido encontrado para importar neste arquivo."}
                </p>

                <Button
                  size="sm"
                  disabled={!canProceed}
                  onClick={() => setConfirmModalOpen(true)}
                  className="h-9 bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  Prosseguir para Restauração
                </Button>
              </div>
            </div>
          );
        })()}
      </StudioPanel>

      {/* Modal de Confirmação Obrigatória de Restauração */}
      {confirmModalOpen && previewResult && (
        <div
          className="hikari-studio-dialog fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="studio-scroll max-h-[88dvh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-[var(--studio-line-strong)] bg-[var(--studio-panel)] p-6 shadow-2xl">
            <div className="flex items-center gap-3 text-amber-300">
              <div className="grid size-9 place-items-center rounded-lg border border-amber-500/35 bg-amber-500/15">
                <AlertTriangle className="size-5" />
              </div>
              <h3 className="text-base font-semibold text-white">
                Confirmar Importação no PostgreSQL
              </h3>
            </div>

            <p className="text-xs leading-relaxed text-[var(--color-muted)]">
              Você está prestes a importar os registros válidos no banco de dados. Novos animes serão cadastrados normalmente e animes já existentes terão apenas o status atualizado (quando diferente), preservando episódios, temporadas, capas, banners, sinopses e edições manuais.
            </p>

            <div className="space-y-1.5 rounded-xl border border-[var(--studio-line)] bg-[var(--studio-panel-alt)] p-3.5 text-xs">
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Registros válidos:</span>
                <span className="studio-tabular font-bold text-white">
                  {previewResult.counts.validCount ?? previewResult.counts.animes}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Novos animes:</span>
                <span className="studio-tabular font-bold text-emerald-300">
                  {previewResult.counts.newAnimesCount ?? 0}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Existentes (status/preservação):</span>
                <span className="studio-tabular font-bold text-white">
                  {previewResult.counts.existingAnimesCount ?? 0}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Registros inválidos ignorados:</span>
                <span className="studio-tabular font-bold text-rose-300">
                  {previewResult.counts.invalidCount ?? 0}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Configurações globais:</span>
                <span className="studio-tabular font-bold text-white">{previewResult.counts.settings}</span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isImporting}
                onClick={() => setConfirmModalOpen(false)}
                className="border-[var(--studio-line)] text-xs"
              >
                Cancelar
              </Button>
              <Button
                size="sm"
                disabled={isImporting}
                onClick={() => void handleExecuteImport()}
                className="bg-violet-600 text-xs font-semibold text-white hover:bg-violet-500"
              >
                {isImporting && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                Confirmar e Gravar no Banco
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Seção 3: Restauração Seletiva de Metadados */}
      <StudioPanel
        title="Restauração Seletiva de Metadados (Backup Completo)"
        description="Recupere gêneros, tags, personagens, elenco/dubladores, direção, equipe técnica e status ausentes/incompletos a partir de um backup anterior, sem sobrescrever capas, banners, sinopses, títulos, notas ou episódios."
        icon={<RefreshCw className="size-4" />}
        bodyClassName="space-y-5"
      >
        <div className="rounded-xl border-2 border-dashed border-[var(--studio-accent-border)] bg-[var(--studio-panel-alt)] p-6 text-center transition-colors hover:border-violet-400/60">
          <input
            type="file"
            id="metadata-recovery-upload-input"
            accept=".json,application/json"
            onChange={(e) => void handleRecoveryFileSelect(e)}
            className="hidden"
          />

          <label
            htmlFor="metadata-recovery-upload-input"
            className="flex cursor-pointer flex-col items-center justify-center space-y-2.5"
          >
            <div className="grid size-12 place-items-center rounded-xl border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-violet-300">
              <Database className="size-6" />
            </div>

            <div>
              <p className="text-xs font-semibold text-white">
                Selecionar backup completo para recuperar metadados ausentes (.json)
              </p>
              <p className="mt-0.5 text-[11px] text-[var(--color-subtle)]">
                Executa primeiro em modo dry-run: compara AniList ID, MAL ID, Kitsu ID e aliases sem criar duplicatas nem apagar episódios
              </p>
            </div>
          </label>
        </div>

        {isValidatingRecovery && (
          <div className="flex items-center justify-center gap-2 p-4 text-xs text-violet-300">
            <Loader2 className="size-4 animate-spin" />
            <span>Comparando registros do backup com o catálogo atual (dry-run)...</span>
          </div>
        )}

        {recoveryPreview && recoveryFile && (
          <div className="space-y-4 rounded-xl border border-violet-500/35 bg-violet-950/15 p-4">
            <div className="flex items-center justify-between border-b border-violet-500/20 pb-3">
              <div className="flex min-w-0 items-center gap-2 text-violet-200">
                <FileCheck2 className="size-4 shrink-0 text-violet-300" />
                <span className="truncate text-xs font-semibold">
                  Prévia Seletiva (Dry-Run): {recoveryFile.name}
                </span>
                <span className="studio-mono shrink-0 text-[10px] text-violet-300/80">
                  ({(recoveryFile.size / 1024).toFixed(1)} KB)
                </span>
              </div>

              <button
                type="button"
                onClick={() => {
                  setRecoveryFile(null);
                  setRecoveryContent(null);
                  setRecoveryPreview(null);
                }}
                className="text-violet-300/80 hover:text-white"
                aria-label="Descartar arquivo de recuperação selecionado"
              >
                <X className="size-4" />
              </button>
            </div>

            <StudioStatStrip
              columns={4}
              items={[
                {
                  label: "Animes a Recuperar",
                  value: recoveryPreview.counts.toRecoverCount.toLocaleString("pt-BR"),
                },
                {
                  label: "Já Completos",
                  value: recoveryPreview.counts.alreadyCompleteCount.toLocaleString("pt-BR"),
                },
                {
                  label: "Sem Correspondência",
                  value: recoveryPreview.counts.unmatchedCount.toLocaleString("pt-BR"),
                },
                {
                  label: "Ignorados (Ambiguidade)",
                  value: recoveryPreview.counts.ambiguousCount.toLocaleString("pt-BR"),
                },
              ]}
            />

            <div className="grid grid-cols-2 gap-2 border-t border-violet-500/20 pt-3 text-xs sm:grid-cols-3 lg:grid-cols-5">
              <div className="rounded-lg bg-violet-950/35 p-2 text-center">
                <div className="text-[10px] text-violet-200/75">Gêneros</div>
                <div className="font-bold text-white">{recoveryPreview.counts.fieldsSummary.genres}</div>
              </div>
              <div className="rounded-lg bg-violet-950/35 p-2 text-center">
                <div className="text-[10px] text-violet-200/75">Personagens</div>
                <div className="font-bold text-white">{recoveryPreview.counts.fieldsSummary.characters}</div>
              </div>
              <div className="rounded-lg bg-violet-950/35 p-2 text-center">
                <div className="text-[10px] text-violet-200/75">Elenco / Dubladores</div>
                <div className="font-bold text-white">{recoveryPreview.counts.fieldsSummary.voiceActors}</div>
              </div>
              <div className="rounded-lg bg-violet-950/35 p-2 text-center">
                <div className="text-[10px] text-violet-200/75">Direção / Equipe</div>
                <div className="font-bold text-white">{recoveryPreview.counts.fieldsSummary.staff}</div>
              </div>
              <div className="rounded-lg bg-violet-950/35 p-2 text-center">
                <div className="text-[10px] text-violet-200/75">Status / Outros</div>
                <div className="font-bold text-emerald-300">
                  {recoveryPreview.counts.fieldsSummary.status + recoveryPreview.counts.fieldsSummary.otherMetadata}
                </div>
              </div>
            </div>

            {recoveryPreview.details.recoverableAnimes.length > 0 && (
              <div className="space-y-1.5 rounded-lg border border-violet-500/25 bg-[var(--studio-panel)] p-3 text-xs">
                <div className="font-semibold text-violet-200">
                  Animes com Metadados a Restaurar ({recoveryPreview.details.recoverableAnimes.length}):
                </div>
                <ul className="max-h-48 space-y-1.5 overflow-y-auto text-[11px]">
                  {recoveryPreview.details.recoverableAnimes.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-col gap-1 border-b border-white/5 pb-1.5 last:border-none last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0">
                        <span className="truncate font-medium text-white">{item.title}</span>
                        <span className="studio-mono ml-2 text-[10px] text-[var(--color-subtle)]">
                          ({item.id} · {item.matchedBy})
                        </span>
                      </div>
                      <span className="studio-mono shrink-0 text-[10px] text-emerald-300">
                        {item.fieldsToRestore.join(", ")}
                        {item.statusTransition
                          ? ` (${item.statusTransition.from || "N/A"} → ${item.statusTransition.to})`
                          : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {recoveryPreview.details.ambiguousRecords.length > 0 && (
              <div className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-950/20 p-3 text-xs">
                <div className="font-semibold text-amber-300">
                  Ignorados por Ambiguidade ou Conflito ({recoveryPreview.details.ambiguousRecords.length}):
                </div>
                <ul className="max-h-24 space-y-1 overflow-y-auto text-[11px] text-amber-200/80">
                  {recoveryPreview.details.ambiguousRecords.map((ar, idx) => (
                    <li key={idx} className="flex items-center justify-between gap-2">
                      <span className="truncate text-white">{ar.title}</span>
                      <span className="studio-mono shrink-0 text-[10px] text-amber-300">{ar.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {recoveryPreview.details.unmatchedRecords.length > 0 && (
              <div className="space-y-1 rounded-lg border border-white/10 bg-[var(--studio-panel-alt)] p-3 text-xs">
                <div className="font-semibold text-[var(--color-muted)]">
                  Registros Sem Correspondência no Catálogo ({recoveryPreview.details.unmatchedRecords.length} — não serão criados):
                </div>
                <ul className="max-h-24 space-y-1 overflow-y-auto text-[11px] text-[var(--color-subtle)]">
                  {recoveryPreview.details.unmatchedRecords.slice(0, 25).map((ur, idx) => (
                    <li key={idx} className="flex items-center justify-between gap-2">
                      <span className="truncate">{ur.title}</span>
                      <span className="studio-mono shrink-0 text-[10px]">{ur.id}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="text-[11px] text-violet-200/80">
                {recoveryPreview.counts.toRecoverCount > 0
                  ? `${recoveryPreview.counts.toRecoverCount} anime(s) terão apenas metadados ausentes recuperados dentro de transação segura.`
                  : "Todos os animes correspondentes já estão completos ou nenhum registro pôde ser associado com segurança."}
              </p>

              <Button
                size="sm"
                disabled={recoveryPreview.counts.toRecoverCount === 0}
                onClick={() => setRecoveryConfirmOpen(true)}
                className="h-9 bg-violet-600 px-4 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                Confirmar Recuperação Seletiva
              </Button>
            </div>
          </div>
        )}
      </StudioPanel>

      {/* Modal de Confirmação da Restauração Seletiva de Metadados */}
      {recoveryConfirmOpen && recoveryPreview && (
        <div
          className="hikari-studio-dialog fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <div className="studio-scroll max-h-[88dvh] w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-[var(--studio-line-strong)] bg-[var(--studio-panel)] p-6 shadow-2xl">
            <div className="flex items-center gap-3 text-violet-300">
              <div className="grid size-9 place-items-center rounded-lg border border-violet-500/35 bg-violet-500/15">
                <RefreshCw className="size-5" />
              </div>
              <h3 className="text-base font-semibold text-white">
                Confirmar Restauração de Metadados
              </h3>
            </div>

            <p className="text-xs leading-relaxed text-[var(--color-muted)]">
              Apenas campos ausentes ou incompletos (gêneros, tags, personagens, elenco/dubladores, direção, equipe técnica, estúdios e status elegível) serão restaurados em transação única. Capas, banners, sinopses, títulos manuais, notas e episódios permanecerão 100% preservados.
            </p>

            <div className="space-y-1.5 rounded-xl border border-[var(--studio-line)] bg-[var(--studio-panel-alt)] p-3.5 text-xs">
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Animes a recuperar:</span>
                <span className="studio-tabular font-bold text-emerald-300">
                  {recoveryPreview.counts.toRecoverCount}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Gêneros / Personagens / Equipe:</span>
                <span className="studio-tabular font-bold text-white">
                  {recoveryPreview.counts.fieldsSummary.genres} / {recoveryPreview.counts.fieldsSummary.characters} / {recoveryPreview.counts.fieldsSummary.staff}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Elenco / Dubladores:</span>
                <span className="studio-tabular font-bold text-white">
                  {recoveryPreview.counts.fieldsSummary.voiceActors}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--color-subtle)]">Ignorados (sem match / ambíguos):</span>
                <span className="studio-tabular font-bold text-amber-300">
                  {recoveryPreview.counts.unmatchedCount + recoveryPreview.counts.ambiguousCount}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isRecovering}
                onClick={() => setRecoveryConfirmOpen(false)}
                className="border-[var(--studio-line)] text-xs"
              >
                Cancelar
              </Button>
              <Button
                size="sm"
                disabled={isRecovering}
                onClick={() => void handleExecuteMetadataRecovery()}
                className="bg-violet-600 text-xs font-semibold text-white hover:bg-violet-500"
              >
                {isRecovering && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                Restaurar Metadados Agora
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AdminBackupPage;
