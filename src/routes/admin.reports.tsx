import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bug,
  CheckCircle2,
  Clock,
  Eye,
  Filter,
  Loader2,
  Search,
  Tv,
  X,
  FileText,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  listAdminEpisodeReports,
  updateEpisodeReportStatus,
  type EpisodeReportAdminItem,
} from "@/lib/episode-reports-admin.functions";
import { EPISODE_REPORT_REASON_LABELS } from "@/lib/episode-report";
import {
  StudioPageHeader,
  StudioPanel,
  StudioStatStrip,
} from "@/components/admin/studio-ui";
import { UserIdentityName } from "@/components/ui/PererinhaIdentity";

export const Route = createFileRoute("/admin/reports")({
  component: AdminEpisodeReportsPage,
});

const STATUS_META: Record<
  string,
  { label: string; color: string; icon: typeof Clock }
> = {
  pending: {
    label: "Pendente",
    color: "bg-amber-500/15 text-amber-300 border-amber-500/30",
    icon: Clock,
  },
  in_review: {
    label: "Em Análise",
    color: "bg-purple-500/15 text-purple-300 border-purple-500/30",
    icon: AlertTriangle,
  },
  resolved: {
    label: "Resolvido",
    color: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
    icon: CheckCircle2,
  },
  closed: {
    label: "Fechado",
    color: "bg-zinc-500/15 text-zinc-400 border-zinc-500/30",
    icon: X,
  },
};

function AdminEpisodeReportsPage() {
  const [reports, setReports] = useState<EpisodeReportAdminItem[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState({
    totalCount: 0,
    pendingCount: 0,
    inReviewCount: 0,
    resolvedCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [page, setPage] = useState(0);
  const limit = 25;

  const [selectedReport, setSelectedReport] =
    useState<EpisodeReportAdminItem | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [adminNotesInput, setAdminNotesInput] = useState("");

  const loadReports = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listAdminEpisodeReports({
        data: {
          status: statusFilter,
          search: searchQuery || undefined,
          limit,
          offset: page * limit,
        },
      });
      setReports(res.reports);
      setTotal(res.total);
      setStats(res.stats);
    } catch {
      toast.error("Erro ao carregar relatos de problemas do servidor.");
    } finally {
      setLoading(false);
    }
  }, [statusFilter, searchQuery, page]);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(0);
    setSearchQuery(searchInput.trim());
  };

  const handleStatusChange = async (
    id: string,
    nextStatus: string,
    notes?: string,
  ) => {
    setUpdatingId(id);
    try {
      await updateEpisodeReportStatus({
        data: {
          id,
          status: nextStatus as any,
          adminNotes: notes ?? selectedReport?.adminNotes ?? undefined,
        },
      });

      setReports((prev) =>
        prev.map((r) =>
          r.id === id
            ? {
                ...r,
                status: nextStatus,
                adminNotes: notes !== undefined ? notes : r.adminNotes,
              }
            : r,
        ),
      );

      if (selectedReport?.id === id) {
        setSelectedReport((prev) =>
          prev
            ? {
                ...prev,
                status: nextStatus,
                adminNotes: notes !== undefined ? notes : prev.adminNotes,
              }
            : null,
        );
      }

      toast.success("Status do relato atualizado com sucesso!");
      void loadReports();
    } catch {
      toast.error("Erro ao atualizar status do relato.");
    } finally {
      setUpdatingId(null);
    }
  };

  const totalPages = Math.ceil(total / limit) || 1;

  return (
    <div className="space-y-6">
      <StudioPageHeader
        kicker="Comunidade & Atendimento"
        title="Relatos de problemas"
        description="Gerencie os relatos de problemas enviados pelos usuários nos episódios (reprodutor, áudio, legendas e carregamento)."
        backTo="/admin"
        backLabel="Voltar ao Painel"
      />

      <StudioStatStrip
        columns={4}
        items={[
          { label: "Total de Relatos", value: stats.totalCount.toLocaleString("pt-BR") },
          {
            label: "Pendentes",
            value: stats.pendingCount.toLocaleString("pt-BR"),
            accent: stats.pendingCount > 0 ? "amber" : "default",
          },
          {
            label: "Em Análise",
            value: stats.inReviewCount.toLocaleString("pt-BR"),
            accent: "violet",
          },
          {
            label: "Resolvidos",
            value: stats.resolvedCount.toLocaleString("pt-BR"),
            accent: "emerald",
          },
        ]}
      />

      <StudioPanel>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <form
            onSubmit={handleSearchSubmit}
            className="flex flex-1 items-center gap-2 max-w-md"
          >
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-zinc-400" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Buscar por anime ou mensagem..."
                className="w-full rounded-xl border border-white/15 bg-black/60 py-2 pl-9 pr-3 text-xs text-white placeholder-zinc-500 focus:border-purple-500 focus:outline-none focus:ring-2 focus:ring-purple-500/30"
              />
            </div>
            <button
              type="submit"
              className="rounded-xl border border-purple-500/30 bg-purple-500/20 px-3.5 py-2 text-xs font-semibold text-purple-200 hover:bg-purple-500/30 transition-colors"
            >
              Buscar
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Filter className="size-4 text-purple-400" />
              <span className="text-xs font-bold text-zinc-300 uppercase">
                Status:
              </span>
            </div>
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(0);
              }}
              className="rounded-xl border border-purple-500/25 bg-black/50 px-3 py-2 text-xs text-white focus:outline-none focus:ring-2 focus:ring-purple-500"
            >
              <option value="all">Todos os Status</option>
              <option value="pending">Pendente</option>
              <option value="in_review">Em Análise</option>
              <option value="resolved">Resolvido</option>
              <option value="closed">Fechado</option>
            </select>

            <button
              type="button"
              onClick={() => void loadReports()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2 text-xs font-semibold text-zinc-300 hover:bg-white/[0.08] hover:text-white transition-colors"
            >
              Atualizar
            </button>
          </div>
        </div>
      </StudioPanel>

      <StudioPanel>
        {loading ? (
          <div className="flex min-h-60 items-center justify-center">
            <Loader2 className="size-6 animate-spin text-purple-400" />
          </div>
        ) : reports.length === 0 ? (
          <div className="flex min-h-60 flex-col items-center justify-center text-center">
            <Bug className="size-10 text-zinc-600 mb-3" />
            <p className="text-sm font-bold text-white">
              Nenhum relato encontrado
            </p>
            <p className="text-xs text-zinc-400 mt-1">
              Os relatos enviados pelos usuários nos episódios aparecerão aqui.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {reports.map((report) => {
              const reasonLabel =
                EPISODE_REPORT_REASON_LABELS[
                  report.reason as keyof typeof EPISODE_REPORT_REASON_LABELS
                ] || report.reason;
              const statMeta = STATUS_META[report.status] || {
                label: report.status,
                color: "bg-zinc-500/15 text-zinc-300 border-zinc-500/30",
                icon: Clock,
              };
              const StatIcon = statMeta.icon;

              return (
                <div
                  key={report.id}
                  className="flex flex-col gap-4 py-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex items-start gap-3.5 min-w-0">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-purple-500/30 bg-purple-500/15 text-purple-300">
                      <Tv className="size-5" />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center rounded-md border border-purple-500/30 bg-purple-500/10 px-2 py-0.5 text-[10px] font-bold uppercase text-purple-300">
                          {reasonLabel}
                        </span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-bold uppercase",
                            statMeta.color,
                          )}
                        >
                          <StatIcon className="size-3" />
                          {statMeta.label}
                        </span>
                        <span className="text-[11px] text-zinc-400">
                          Ep. {report.episodeNumber} •{" "}
                          {new Date(report.createdAt).toLocaleDateString(
                            "pt-BR",
                            {
                              day: "2-digit",
                              month: "2-digit",
                              year: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            },
                          )}
                        </span>
                      </div>

                      <h3 className="text-sm font-bold text-white truncate">
                        {report.animeTitle || report.animeId}
                      </h3>

                      {report.description ? (
                        <p className="text-xs text-zinc-300 line-clamp-2 leading-relaxed">
                          "{report.description}"
                        </p>
                      ) : (
                        <p className="text-xs text-zinc-500 italic">
                          Nenhuma mensagem adicional informada.
                        </p>
                      )}

                      <div className="flex items-center gap-2 pt-0.5 text-[11px] text-zinc-400">
                        <span>Remetente:</span>
                        {report.reporterUserId ? (
                          <UserIdentityName
                            userId={report.reporterUserId}
                            fallbackName={report.reporterName || "Usuário"}
                            size="xs"
                            inline
                          />
                        ) : (
                          <span className="text-zinc-300 font-medium">
                            Visitante Anônimo
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    <select
                      value={report.status}
                      disabled={updatingId === report.id}
                      onChange={(e) =>
                        handleStatusChange(report.id, e.target.value)
                      }
                      className="rounded-lg border border-purple-500/25 bg-black/60 px-2.5 py-1.5 text-xs font-semibold text-white focus:outline-none focus:ring-2 focus:ring-purple-500"
                    >
                      <option value="pending">Pendente</option>
                      <option value="in_review">Em Análise</option>
                      <option value="resolved">Resolvido</option>
                      <option value="closed">Fechado</option>
                    </select>

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedReport(report);
                        setAdminNotesInput(report.adminNotes || "");
                      }}
                      className="flex size-8 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-zinc-300 hover:bg-white/[0.1] hover:text-white transition-colors"
                      title="Ver detalhes completos"
                    >
                      <Eye className="size-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Paginação */}
        {totalPages > 1 && (
          <div className="mt-6 flex items-center justify-between border-t border-white/10 pt-4">
            <span className="text-xs text-zinc-400">
              Mostrando {reports.length} de {total} relatos (Página {page + 1} de{" "}
              {totalPages})
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page === 0 || loading}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-white/[0.08] disabled:opacity-40"
              >
                Anterior
              </button>
              <button
                type="button"
                disabled={page + 1 >= totalPages || loading}
                onClick={() => setPage((p) => p + 1)}
                className="rounded-lg border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-white/[0.08] disabled:opacity-40"
              >
                Próxima
              </button>
            </div>
          </div>
        )}
      </StudioPanel>

      {/* Modal de Detalhes Completos */}
      {selectedReport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="relative w-full max-w-2xl overflow-hidden rounded-3xl border border-purple-500/30 bg-[#0d0b18] p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 pb-4">
              <div className="flex items-center gap-2.5">
                <div className="flex size-9 items-center justify-center rounded-xl bg-purple-500/20 text-purple-300">
                  <FileText className="size-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    Detalhes do Relato de Problema
                  </h3>
                  <p className="text-xs text-zinc-400">
                    ID: {selectedReport.id} • Enviado em{" "}
                    {new Date(selectedReport.createdAt).toLocaleString("pt-BR")}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedReport(null)}
                className="flex size-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white"
              >
                <X className="size-5" />
              </button>
            </div>

            <div className="my-6 space-y-4 max-h-[60vh] overflow-y-auto pr-1">
              <div className="grid grid-cols-2 gap-4">
                <div className="rounded-xl border border-white/5 bg-white/[0.02] p-3">
                  <span className="text-[10px] font-bold uppercase text-zinc-500">
                    Tipo de Problema
                  </span>
                  <p className="mt-0.5 text-sm font-semibold text-purple-300">
                    {EPISODE_REPORT_REASON_LABELS[
                      selectedReport.reason as keyof typeof EPISODE_REPORT_REASON_LABELS
                    ] || selectedReport.reason}
                  </p>
                </div>
                <div className="rounded-xl border border-white/5 bg-white/[0.02] p-3">
                  <span className="text-[10px] font-bold uppercase text-zinc-500">
                    Status Atual
                  </span>
                  <p className="mt-0.5 text-sm font-semibold text-white">
                    {STATUS_META[selectedReport.status]?.label ||
                      selectedReport.status}
                  </p>
                </div>
              </div>

              <div className="rounded-xl border border-white/5 bg-white/[0.02] p-3">
                <span className="text-[10px] font-bold uppercase text-zinc-500">
                  Anime / Episódio
                </span>
                <p className="mt-0.5 text-sm font-bold text-white">
                  {selectedReport.animeTitle || selectedReport.animeId} —
                  Episódio {selectedReport.episodeNumber}
                </p>
                <p className="mt-1 text-[11px] text-zinc-400">
                  Anime ID: {selectedReport.animeId} {selectedReport.episodeId ? `• Episódio ID: ${selectedReport.episodeId}` : ""}
                  {selectedReport.hikariPlayerEpisodeId ? ` • Player ID: ${selectedReport.hikariPlayerEpisodeId}` : ""}
                </p>
              </div>

              <div className="rounded-xl border border-white/5 bg-white/[0.02] p-3">
                <span className="text-[10px] font-bold uppercase text-zinc-500">
                  Usuário Remetente
                </span>
                <div className="mt-1 flex items-center gap-2 text-sm text-white">
                  {selectedReport.reporterUserId ? (
                    <>
                      <UserIdentityName
                        userId={selectedReport.reporterUserId}
                        fallbackName={selectedReport.reporterName || "Usuário"}
                        size="xs"
                        inline
                      />
                      {selectedReport.reporterEmail && (
                        <span className="text-xs text-zinc-400">
                          ({selectedReport.reporterEmail})
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="text-zinc-300 font-medium">
                      Visitante Anônimo (Key: {selectedReport.reporterKey.slice(0, 16)}...)
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-1">
                <span className="text-[10px] font-bold uppercase text-zinc-500">
                  Mensagem Completa Enviada pelo Usuário (Legível sem truncamento)
                </span>
                <div className="rounded-xl border border-purple-500/20 bg-black/50 p-4 text-sm text-zinc-100 leading-relaxed whitespace-pre-wrap">
                  {selectedReport.description || (
                    <span className="text-zinc-500 italic">
                      Nenhuma descrição detalhada informada pelo usuário.
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-1.5 pt-2 border-t border-white/10">
                <label className="text-[10px] font-bold uppercase text-zinc-500 block">
                  Anotações Administrativas (Opcional)
                </label>
                <textarea
                  rows={3}
                  value={adminNotesInput}
                  onChange={(e) => setAdminNotesInput(e.target.value)}
                  placeholder="Adicione notas internas sobre a verificação deste problema..."
                  className="w-full rounded-xl border border-white/15 bg-black/60 p-3 text-xs text-white placeholder-zinc-500 focus:border-purple-500 focus:outline-none focus:ring-2 focus:ring-purple-500/30"
                />
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-white/10 pt-4">
              <div className="flex items-center gap-2">
                <span className="text-xs text-zinc-400">Alterar Status:</span>
                <select
                  value={selectedReport.status}
                  onChange={(e) =>
                    handleStatusChange(
                      selectedReport.id,
                      e.target.value,
                      adminNotesInput,
                    )
                  }
                  className="rounded-lg border border-purple-500/25 bg-black/60 px-2.5 py-1.5 text-xs font-semibold text-white focus:outline-none focus:ring-2 focus:ring-purple-500"
                >
                  <option value="pending">Pendente</option>
                  <option value="in_review">Em Análise</option>
                  <option value="resolved">Resolvido</option>
                  <option value="closed">Fechado</option>
                </select>
              </div>

              <button
                type="button"
                onClick={() => {
                  if (adminNotesInput !== selectedReport.adminNotes) {
                    handleStatusChange(
                      selectedReport.id,
                      selectedReport.status,
                      adminNotesInput,
                    );
                  }
                  setSelectedReport(null);
                }}
                className="rounded-xl bg-purple-600 px-4 py-2 text-xs font-semibold text-white hover:bg-purple-700 transition-colors"
              >
                Salvar e Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
