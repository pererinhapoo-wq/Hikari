import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Database,
  Eye,
  Filter,
  GitBranch,
  Layers,
  Loader2,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  Wifi,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface DryRunAnimeUpdateItem {
  id: string;
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  year: number | null;
  stage: string;
  manualFieldsPreserved: string[];
  customImagesPreserved: {
    cover: boolean;
    banner: boolean;
  };
  hasExistingSeason: boolean | null;
}

export interface DryRunAnimeInsertItem {
  id: string;
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  year: number | null;
  season: string | null;
  status: string | null;
  stage: string;
}

export interface DryRunIgnoredItem {
  anilistId: number;
  existingId: string | null;
  title: string;
  reason: string;
  stage: string;
}

export interface DryRunAmbiguousItem {
  anilistId: number;
  title: string;
  reason: string;
  candidateIds: string[];
  stage: string;
}

export interface DryRunSeasonItem {
  season: string;
  year: number;
  pagesFetched: number;
  mediaCount: number;
  hasNextPage: boolean;
}

export interface DryRunScheduleItem {
  id: string;
  anilistId: number;
  animeId: string;
  title: string;
  episode: number;
  airingAt: string;
}

export interface DryRunApiErrorItem {
  stage: string;
  page?: number;
  season?: string;
  status: number | null;
  message: string;
  at: string;
}

export interface DryRunApiDiagnostics {
  httpRequestsCount: number;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitReset: number | null;
  rateLimitHits: number;
  retriesCount: number;
  graphqlWarnings: string[];
  limitWarnings: string[];
  errors: DryRunApiErrorItem[];
}

export interface ReadOnlyAudit {
  selectQueriesCount: number;
  blockedWritesCount: number;
  redisWritesCount: number;
  tursoSyncCallsCount: number;
}

export interface DryRunBatchResult {
  status: string;
  mode?: string;
  dryRun?: boolean;
  readOnlyVerified?: boolean;
  paused?: boolean;
  completed?: boolean;
  incomplete?: boolean;
  nextCursor?: {
    mode: string;
    stage: string;
    page: number;
    seasonIndex: number;
    startedAt: number;
    updatedAt?: number;
  } | null;
  totalProcessed?: number;
  dryRunReport?: {
    readOnlyVerified: boolean;
    summary: {
      totalProcessed: number;
      uniqueAnimeCount: number;
      wouldUpdateCount: number;
      wouldInsertCount: number;
      ignoredCount: number;
      ambiguousCount: number;
      identifiedSeasonsCount: number;
      wouldCreateDefaultSeasonCount: number;
      existingSeasonsPreservedCount: number;
      identifiedSchedulesCount: number;
    };
    items: {
      toUpdate: DryRunAnimeUpdateItem[];
      toInsert: DryRunAnimeInsertItem[];
      ignored: DryRunIgnoredItem[];
      ambiguous: DryRunAmbiguousItem[];
      seasons: DryRunSeasonItem[];
      schedules: DryRunScheduleItem[];
    };
    apiDiagnostics: DryRunApiDiagnostics;
    stageProgress: {
      currentStage: string;
      stageList: string[];
      seasonCombosTotal: number;
    };
  };
  readOnlyAudit?: ReadOnlyAudit;
}

export interface DryRunAccumulator {
  batchesCount: number;
  totalProcessed: number;
  completed: boolean;
  incomplete: boolean;
  stoppedByUser: boolean;
  readOnlyVerified: boolean;
  currentStage: string;
  stageList: string[];
  seasonCombosTotal: number;
  wouldCreateDefaultSeasonCount: number;
  existingSeasonsPreservedCount: number;
  toUpdate: DryRunAnimeUpdateItem[];
  toInsert: DryRunAnimeInsertItem[];
  ignored: DryRunIgnoredItem[];
  ambiguous: DryRunAmbiguousItem[];
  seasons: DryRunSeasonItem[];
  schedules: DryRunScheduleItem[];
  apiDiagnostics: DryRunApiDiagnostics;
  readOnlyAudit: ReadOnlyAudit;
  startedAtMs: number;
  finishedAtMs: number | null;
}

export function createInitialDryRunAccumulator(startedAtMs = Date.now()): DryRunAccumulator {
  return {
    batchesCount: 0,
    totalProcessed: 0,
    completed: false,
    incomplete: false,
    stoppedByUser: false,
    readOnlyVerified: true,
    currentStage: "trending",
    stageList: ["trending", "popular", "top", "recent", "seasons", "schedule"],
    seasonCombosTotal: 12,
    wouldCreateDefaultSeasonCount: 0,
    existingSeasonsPreservedCount: 0,
    toUpdate: [],
    toInsert: [],
    ignored: [],
    ambiguous: [],
    seasons: [],
    schedules: [],
    apiDiagnostics: {
      httpRequestsCount: 0,
      rateLimitLimit: null,
      rateLimitRemaining: null,
      rateLimitReset: null,
      rateLimitHits: 0,
      retriesCount: 0,
      graphqlWarnings: [],
      limitWarnings: [],
      errors: [],
    },
    readOnlyAudit: {
      selectQueriesCount: 0,
      blockedWritesCount: 0,
      redisWritesCount: 0,
      tursoSyncCallsCount: 0,
    },
    startedAtMs,
    finishedAtMs: null,
  };
}

export function mergeDryRunBatchReport(
  prev: DryRunAccumulator,
  batch: DryRunBatchResult,
): DryRunAccumulator {
  const report = batch.dryRunReport;

  const updateMap = new Map<string, DryRunAnimeUpdateItem>();
  for (const item of prev.toUpdate) updateMap.set(item.id, item);
  for (const item of report?.items?.toUpdate ?? []) {
    const existing = updateMap.get(item.id);
    if (!existing) {
      updateMap.set(item.id, item);
    } else {
      updateMap.set(item.id, {
        ...existing,
        ...item,
        hasExistingSeason:
          item.hasExistingSeason !== null ? item.hasExistingSeason : existing.hasExistingSeason,
        manualFieldsPreserved: Array.from(
          new Set([...existing.manualFieldsPreserved, ...item.manualFieldsPreserved]),
        ),
      });
    }
  }

  const insertMap = new Map<string, DryRunAnimeInsertItem>();
  for (const item of prev.toInsert) insertMap.set(item.id, item);
  for (const item of report?.items?.toInsert ?? []) {
    if (!insertMap.has(item.id)) {
      insertMap.set(item.id, item);
    }
  }

  const ignoredMap = new Map<string, DryRunIgnoredItem>();
  for (const item of prev.ignored) {
    ignoredMap.set(`${item.anilistId}:${item.reason}:${item.existingId ?? ""}`, item);
  }
  for (const item of report?.items?.ignored ?? []) {
    const key = `${item.anilistId}:${item.reason}:${item.existingId ?? ""}`;
    if (!ignoredMap.has(key)) ignoredMap.set(key, item);
  }

  const ambiguousMap = new Map<string, DryRunAmbiguousItem>();
  for (const item of prev.ambiguous) {
    ambiguousMap.set(`${item.anilistId}:${item.reason}:${item.candidateIds.join(",")}`, item);
  }
  for (const item of report?.items?.ambiguous ?? []) {
    const key = `${item.anilistId}:${item.reason}:${item.candidateIds.join(",")}`;
    if (!ambiguousMap.has(key)) ambiguousMap.set(key, item);
  }

  const seasonsMap = new Map<string, DryRunSeasonItem>();
  for (const item of prev.seasons) {
    seasonsMap.set(`${item.season}-${item.year}`, { ...item });
  }
  for (const item of report?.items?.seasons ?? []) {
    const key = `${item.season}-${item.year}`;
    const existing = seasonsMap.get(key);
    if (!existing) {
      seasonsMap.set(key, { ...item });
    } else {
      seasonsMap.set(key, {
        season: item.season,
        year: item.year,
        pagesFetched: existing.pagesFetched + item.pagesFetched,
        mediaCount: existing.mediaCount + item.mediaCount,
        hasNextPage: item.hasNextPage,
      });
    }
  }

  const schedulesMap = new Map<string, DryRunScheduleItem>();
  for (const item of prev.schedules) schedulesMap.set(item.id, item);
  for (const item of report?.items?.schedules ?? []) {
    schedulesMap.set(item.id, item);
  }

  const toUpdate = Array.from(updateMap.values());
  const toInsert = Array.from(insertMap.values());
  const ignored = Array.from(ignoredMap.values());
  const ambiguous = Array.from(ambiguousMap.values());
  const seasons = Array.from(seasonsMap.values());
  const schedules = Array.from(schedulesMap.values());

  let wouldCreateDefaultSeasonCount = toInsert.length;
  let existingSeasonsPreservedCount = 0;
  for (const upd of toUpdate) {
    if (upd.hasExistingSeason === true) {
      existingSeasonsPreservedCount += 1;
    } else if (upd.hasExistingSeason === false) {
      wouldCreateDefaultSeasonCount += 1;
    }
  }

  const diag = report?.apiDiagnostics;
  const mergedGraphqlWarnings = Array.from(
    new Set([...prev.apiDiagnostics.graphqlWarnings, ...(diag?.graphqlWarnings ?? [])]),
  ).slice(0, 100);
  const mergedLimitWarnings = Array.from(
    new Set([...prev.apiDiagnostics.limitWarnings, ...(diag?.limitWarnings ?? [])]),
  ).slice(0, 100);
  const mergedErrors = [...prev.apiDiagnostics.errors, ...(diag?.errors ?? [])].slice(0, 200);

  const audit = batch.readOnlyAudit;
  const isCompleted = batch.completed === true && !batch.paused;

  return {
    batchesCount: prev.batchesCount + 1,
    totalProcessed: prev.totalProcessed + (report?.summary?.totalProcessed ?? batch.totalProcessed ?? 0),
    completed: isCompleted,
    incomplete: prev.incomplete || batch.incomplete === true,
    stoppedByUser: false,
    readOnlyVerified: prev.readOnlyVerified && (batch.readOnlyVerified ?? true),
    currentStage: report?.stageProgress?.currentStage ?? prev.currentStage,
    stageList:
      report?.stageProgress?.stageList && report.stageProgress.stageList.length > 0
        ? report.stageProgress.stageList
        : prev.stageList,
    seasonCombosTotal:
      report?.stageProgress?.seasonCombosTotal ?? prev.seasonCombosTotal,
    wouldCreateDefaultSeasonCount,
    existingSeasonsPreservedCount,
    toUpdate,
    toInsert,
    ignored,
    ambiguous,
    seasons,
    schedules,
    apiDiagnostics: {
      httpRequestsCount:
        prev.apiDiagnostics.httpRequestsCount + (diag?.httpRequestsCount ?? 0),
      rateLimitLimit: diag?.rateLimitLimit ?? prev.apiDiagnostics.rateLimitLimit,
      rateLimitRemaining:
        diag?.rateLimitRemaining ?? prev.apiDiagnostics.rateLimitRemaining,
      rateLimitReset: diag?.rateLimitReset ?? prev.apiDiagnostics.rateLimitReset,
      rateLimitHits: prev.apiDiagnostics.rateLimitHits + (diag?.rateLimitHits ?? 0),
      retriesCount: prev.apiDiagnostics.retriesCount + (diag?.retriesCount ?? 0),
      graphqlWarnings: mergedGraphqlWarnings,
      limitWarnings: mergedLimitWarnings,
      errors: mergedErrors,
    },
    readOnlyAudit: {
      selectQueriesCount:
        prev.readOnlyAudit.selectQueriesCount + (audit?.selectQueriesCount ?? 0),
      blockedWritesCount:
        prev.readOnlyAudit.blockedWritesCount + (audit?.blockedWritesCount ?? 0),
      redisWritesCount: 0,
      tursoSyncCallsCount: 0,
    },
    startedAtMs: prev.startedAtMs,
    finishedAtMs: isCompleted ? Date.now() : prev.finishedAtMs,
  };
}

type DryRunTab =
  | "toUpdate"
  | "toInsert"
  | "ignored"
  | "ambiguous"
  | "seasons"
  | "schedules"
  | "api";

const REASON_LABELS: Record<string, string> = {
  archived_row_preserved: "Registro arquivado preservado",
  schedule_skipped_target_unresolved: "Anime ignorado/ambíguo no calendário",
  ambiguous_id_alias: "Múltiplos alvos na tabela de aliases de ID",
  ambiguous_mal_id: "Múltiplos candidatos com mesmo MAL ID",
  ambiguous_title_fallback: "Múltiplos candidatos compatíveis por título",
};

const STAGE_LABELS: Record<string, string> = {
  trending: "Em alta",
  popular: "Populares",
  top: "Mais avaliados",
  recent: "Atualizados recentemente",
  seasons: "Temporadas",
  schedule: "Calendário",
};

const brtDateFormatter = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  dateStyle: "short",
  timeStyle: "short",
});

function formatBrt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${brtDateFormatter.format(date)} BRT`;
}

export function CalendarDryRunPanel({
  simulation,
  isRunning,
  errorMessage,
}: {
  simulation: DryRunAccumulator | null;
  isRunning: boolean;
  errorMessage: string | null;
}) {
  const [activeTab, setActiveTab] = useState<DryRunTab>("toUpdate");
  const [searchTerm, setSearchTerm] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(50);

  const normalizedQuery = searchTerm.trim().toLowerCase();

  const filteredUpdate = useMemo(() => {
    if (!simulation) return [];
    if (!normalizedQuery) return simulation.toUpdate;
    return simulation.toUpdate.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.id.toLowerCase().includes(normalizedQuery) ||
        String(item.anilistId).includes(normalizedQuery) ||
        item.stage.toLowerCase().includes(normalizedQuery),
    );
  }, [simulation, normalizedQuery]);

  const filteredInsert = useMemo(() => {
    if (!simulation) return [];
    if (!normalizedQuery) return simulation.toInsert;
    return simulation.toInsert.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.id.toLowerCase().includes(normalizedQuery) ||
        String(item.anilistId).includes(normalizedQuery) ||
        item.stage.toLowerCase().includes(normalizedQuery),
    );
  }, [simulation, normalizedQuery]);

  const filteredIgnored = useMemo(() => {
    if (!simulation) return [];
    if (!normalizedQuery) return simulation.ignored;
    return simulation.ignored.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        String(item.anilistId).includes(normalizedQuery) ||
        item.reason.toLowerCase().includes(normalizedQuery) ||
        (item.existingId ?? "").toLowerCase().includes(normalizedQuery),
    );
  }, [simulation, normalizedQuery]);

  const filteredAmbiguous = useMemo(() => {
    if (!simulation) return [];
    if (!normalizedQuery) return simulation.ambiguous;
    return simulation.ambiguous.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        String(item.anilistId).includes(normalizedQuery) ||
        item.reason.toLowerCase().includes(normalizedQuery) ||
        item.candidateIds.some((id) => id.toLowerCase().includes(normalizedQuery)),
    );
  }, [simulation, normalizedQuery]);

  const filteredSeasons = useMemo(() => {
    if (!simulation) return [];
    if (!normalizedQuery) return simulation.seasons;
    return simulation.seasons.filter(
      (item) =>
        item.season.toLowerCase().includes(normalizedQuery) ||
        String(item.year).includes(normalizedQuery),
    );
  }, [simulation, normalizedQuery]);

  const filteredSchedules = useMemo(() => {
    if (!simulation) return [];
    if (!normalizedQuery) return simulation.schedules;
    return simulation.schedules.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.animeId.toLowerCase().includes(normalizedQuery) ||
        String(item.anilistId).includes(normalizedQuery) ||
        String(item.episode).includes(normalizedQuery),
    );
  }, [simulation, normalizedQuery]);

  if (!simulation && !errorMessage) return null;

  const elapsedSeconds = simulation
    ? Math.max(
        0,
        Math.round(
          ((simulation.finishedAtMs ?? Date.now()) - simulation.startedAtMs) / 1000,
        ),
      )
    : 0;

  const currentStageIdx = simulation
    ? Math.max(0, simulation.stageList.indexOf(simulation.currentStage))
    : 0;
  const stageTotal = simulation?.stageList.length || 6;
  const apiIssuesCount = simulation
    ? simulation.apiDiagnostics.errors.length + simulation.apiDiagnostics.rateLimitHits
    : 0;

  const handleSelectTab = (tab: DryRunTab) => {
    setActiveTab(tab);
    setVisibleLimit(50);
  };

  return (
    <div
      className="space-y-4 rounded-xl border border-sky-500/30 bg-[var(--studio-panel-alt)] p-4"
      data-testid="calendar-dry-run-panel"
    >
      {/* Banner explícito de somente leitura */}
      <div className="flex flex-col gap-3 rounded-xl border border-emerald-500/35 bg-emerald-950/25 p-3.5 text-emerald-100 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="grid size-8 shrink-0 place-items-center rounded-lg border border-emerald-500/40 bg-emerald-500/20 text-emerald-300">
            {isRunning ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ShieldCheck className="size-4" />
            )}
          </div>
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="studio-mono text-[11px] font-bold tracking-wider text-emerald-300 uppercase">
                SIMULAÇÃO SOMENTE LEITURA — NENHUMA GRAVAÇÃO REALIZADA
              </span>
              {simulation?.stoppedByUser && (
                <span className="studio-mono rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                  INTERROMPIDA PELO ADMIN
                </span>
              )}
              {simulation?.incomplete && (
                <span className="studio-mono rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                  COM AVISOS/ERROS DE API
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-emerald-200/90">
              {simulation
                ? `Apenas consultas SELECT executadas no Neon CORE (${simulation.readOnlyAudit.selectQueriesCount.toLocaleString("pt-BR")} SELECTs, 0 INSERT/UPDATE/DELETE, 0 escritas Redis PUBLIC1/2/3 ou INTERNAL, 0 Turso).`
                : "Modo somente leitura verificado — nenhuma alteração será gravada."}
            </p>
          </div>
        </div>

        {simulation && (
          <div className="studio-mono flex shrink-0 flex-wrap items-center gap-3 text-[11px] text-emerald-200/90">
            <span>Lotes: {simulation.batchesCount}</span>
            <span>Processados: {simulation.totalProcessed.toLocaleString("pt-BR")}</span>
            <span>Tempo: {elapsedSeconds}s</span>
          </div>
        )}
      </div>

      {errorMessage && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/25 px-4 py-3 text-xs text-rose-200">
          <strong className="font-semibold text-white">Erro durante a simulação:</strong>{" "}
          {errorMessage}
        </div>
      )}

      {simulation && (
        <>
          {/* Barra de etapas */}
          <div className="space-y-2 rounded-lg border border-[var(--studio-line)] bg-black/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="font-semibold text-[var(--color-fg)]">
                {isRunning
                  ? `Executando etapa: ${STAGE_LABELS[simulation.currentStage] ?? simulation.currentStage}...`
                  : simulation.completed
                    ? "Simulação completa finalizada"
                    : simulation.stoppedByUser
                      ? `Simulação pausada na etapa: ${STAGE_LABELS[simulation.currentStage] ?? simulation.currentStage}`
                      : `Etapa atual: ${STAGE_LABELS[simulation.currentStage] ?? simulation.currentStage}`}
              </span>
              <span className="studio-mono text-[var(--color-muted)]">
                Etapa {Math.min(currentStageIdx + 1, stageTotal)}/{stageTotal}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
              {simulation.stageList.map((stage, idx) => {
                const isDone = simulation.completed || idx < currentStageIdx;
                const isActive = !simulation.completed && idx === currentStageIdx;
                return (
                  <div
                    key={stage}
                    className={cn(
                      "rounded-md border px-2 py-1 text-center text-[10px] font-medium transition-colors",
                      isDone
                        ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-200"
                        : isActive
                          ? "border-sky-500/45 bg-sky-500/20 text-sky-200"
                          : "border-[var(--studio-line)] bg-white/[0.02] text-[var(--color-subtle)]",
                    )}
                  >
                    {STAGE_LABELS[stage] ?? stage}
                  </div>
                );
              })}
            </div>
          </div>

          {/* 7 cartões de resumo */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 xl:grid-cols-7">
            <button
              type="button"
              onClick={() => handleSelectTab("toUpdate")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "toUpdate"
                  ? "border-sky-400/50 bg-sky-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <RefreshCw className="size-3 text-sky-300" />
                <span>Atualizariam</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {simulation.toUpdate.length.toLocaleString("pt-BR")}
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSelectTab("toInsert")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "toInsert"
                  ? "border-emerald-400/50 bg-emerald-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <PlusCircle className="size-3 text-emerald-300" />
                <span>Novos</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {simulation.toInsert.length.toLocaleString("pt-BR")}
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSelectTab("ignored")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "ignored"
                  ? "border-amber-400/50 bg-amber-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <Eye className="size-3 text-amber-300" />
                <span>Ignorados</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {simulation.ignored.length.toLocaleString("pt-BR")}
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSelectTab("ambiguous")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "ambiguous"
                  ? "border-rose-400/50 bg-rose-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <GitBranch className="size-3 text-rose-300" />
                <span>Ambíguas</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {simulation.ambiguous.length.toLocaleString("pt-BR")}
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSelectTab("seasons")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "seasons"
                  ? "border-violet-400/50 bg-violet-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <Layers className="size-3 text-violet-300" />
                <span>Temporadas</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {simulation.seasons.length.toLocaleString("pt-BR")}
              </div>
              <div className="mt-0.5 text-[10px] text-[var(--color-subtle)]">
                {simulation.wouldCreateDefaultSeasonCount} padrão /{" "}
                {simulation.existingSeasonsPreservedCount} preservadas
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSelectTab("schedules")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "schedules"
                  ? "border-indigo-400/50 bg-indigo-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <CalendarClock className="size-3 text-indigo-300" />
                <span>Calendário</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {simulation.schedules.length.toLocaleString("pt-BR")}
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSelectTab("api")}
              className={cn(
                "rounded-lg border p-3 text-left transition-colors",
                activeTab === "api"
                  ? "border-amber-400/50 bg-amber-500/10"
                  : "border-[var(--studio-line)] bg-black/20 hover:bg-white/[0.03]",
              )}
            >
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <Wifi className="size-3 text-amber-300" />
                <span>Erros / 429</span>
              </div>
              <div className="studio-tabular mt-1 text-lg font-bold text-white">
                {apiIssuesCount.toLocaleString("pt-BR")}
              </div>
              <div className="mt-0.5 text-[10px] text-[var(--color-subtle)]">
                {simulation.apiDiagnostics.httpRequestsCount} reqs HTTP
              </div>
            </button>
          </div>

          {/* Barra de abas + filtro */}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ["toUpdate", `Atualizar (${simulation.toUpdate.length})`],
                  ["toInsert", `Novos (${simulation.toInsert.length})`],
                  ["ignored", `Ignorados (${simulation.ignored.length})`],
                  ["ambiguous", `Ambíguas (${simulation.ambiguous.length})`],
                  ["seasons", `Temporadas (${simulation.seasons.length})`],
                  ["schedules", `Calendário (${simulation.schedules.length})`],
                  ["api", `API & Limites (${apiIssuesCount})`],
                ] as const
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => handleSelectTab(tabKey)}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                    activeTab === tabKey
                      ? "border-violet-400/50 bg-violet-500/20 text-white"
                      : "border-[var(--studio-line)] bg-black/20 text-[var(--color-muted)] hover:bg-white/[0.05] hover:text-white",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {activeTab !== "api" && (
              <div className="relative w-full sm:w-64">
                <Filter className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--color-subtle)]" />
                <Input
                  value={searchTerm}
                  onChange={(e) => {
                    setSearchTerm(e.target.value);
                    setVisibleLimit(50);
                  }}
                  placeholder="Filtrar por título, ID ou motivo..."
                  className="studio-input h-8 pl-8 text-xs"
                />
              </div>
            )}
          </div>

          {/* Conteúdo por aba */}
          {activeTab === "toUpdate" && (
            <PaginatedDryRunTable
              emptyText="Nenhum anime existente identificado para atualização nesta simulação."
              headers={["ID Interno", "AniList / MAL", "Título", "Ano / Formato", "Campos & Mídia Preservados", "Temporada Padrão"]}
              totalCount={filteredUpdate.length}
              visibleLimit={visibleLimit}
              onLoadMore={() => setVisibleLimit((n) => n + 50)}
              rows={filteredUpdate.slice(0, visibleLimit).map((item) => (
                <tr key={item.id} className="hover:bg-white/[0.02]">
                  <td className="studio-mono px-3 py-2 text-[11px] text-sky-200">{item.id}</td>
                  <td className="studio-mono px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    AL:{item.anilistId} {item.malId ? `| MAL:${item.malId}` : ""}
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{item.title}</td>
                  <td className="px-3 py-2 text-[var(--color-muted)]">
                    {item.year ?? "--"} · {item.format ?? "--"}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    {[
                      item.manualFieldsPreserved.length > 0
                        ? `${item.manualFieldsPreserved.length} manual(is)`
                        : null,
                      item.customImagesPreserved.cover ? "Capa local" : null,
                      item.customImagesPreserved.banner ? "Banner local" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "Atualização padrão"}
                  </td>
                  <td className="px-3 py-2 text-[11px]">
                    {item.hasExistingSeason === true ? (
                      <span className="text-emerald-300">Existente preservada</span>
                    ) : item.hasExistingSeason === false ? (
                      <span className="text-amber-300">Criaria Temporada 1</span>
                    ) : (
                      <span className="text-[var(--color-subtle)]">Pendente</span>
                    )}
                  </td>
                </tr>
              ))}
            />
          )}

          {activeTab === "toInsert" && (
            <PaginatedDryRunTable
              emptyText="Nenhum anime novo identificado nesta simulação."
              headers={["ID Gerado", "AniList / MAL", "Título", "Temporada / Ano", "Status", "Etapa"]}
              totalCount={filteredInsert.length}
              visibleLimit={visibleLimit}
              onLoadMore={() => setVisibleLimit((n) => n + 50)}
              rows={filteredInsert.slice(0, visibleLimit).map((item) => (
                <tr key={item.id} className="hover:bg-white/[0.02]">
                  <td className="studio-mono px-3 py-2 text-[11px] text-emerald-300">{item.id}</td>
                  <td className="studio-mono px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    AL:{item.anilistId} {item.malId ? `| MAL:${item.malId}` : ""}
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{item.title}</td>
                  <td className="px-3 py-2 text-[var(--color-muted)]">
                    {[item.season, item.year, item.format].filter(Boolean).join(" · ") || "--"}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    {item.status ?? "--"}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-[var(--color-subtle)]">
                    {STAGE_LABELS[item.stage] ?? item.stage}
                  </td>
                </tr>
              ))}
            />
          )}

          {activeTab === "ignored" && (
            <PaginatedDryRunTable
              emptyText="Nenhum registro ignorado nesta simulação."
              headers={["AniList ID", "ID Existente", "Título", "Motivo", "Etapa"]}
              totalCount={filteredIgnored.length}
              visibleLimit={visibleLimit}
              onLoadMore={() => setVisibleLimit((n) => n + 50)}
              rows={filteredIgnored.slice(0, visibleLimit).map((item, idx) => (
                <tr key={`${item.anilistId}-${item.reason}-${idx}`} className="hover:bg-white/[0.02]">
                  <td className="studio-mono px-3 py-2 text-[11px] text-amber-200">
                    {item.anilistId}
                  </td>
                  <td className="studio-mono px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    {item.existingId ?? "--"}
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{item.title}</td>
                  <td className="px-3 py-2 text-[11px] text-amber-200">
                    {REASON_LABELS[item.reason] ?? item.reason}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-[var(--color-subtle)]">
                    {STAGE_LABELS[item.stage] ?? item.stage}
                  </td>
                </tr>
              ))}
            />
          )}

          {activeTab === "ambiguous" && (
            <PaginatedDryRunTable
              emptyText="Nenhuma identidade ambígua detectada nesta simulação."
              headers={["AniList ID", "Título", "Motivo da Ambiguidade", "Candidatos no Banco", "Etapa"]}
              totalCount={filteredAmbiguous.length}
              visibleLimit={visibleLimit}
              onLoadMore={() => setVisibleLimit((n) => n + 50)}
              rows={filteredAmbiguous.slice(0, visibleLimit).map((item, idx) => (
                <tr key={`${item.anilistId}-${item.reason}-${idx}`} className="hover:bg-white/[0.02]">
                  <td className="studio-mono px-3 py-2 text-[11px] text-rose-300">
                    {item.anilistId}
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{item.title}</td>
                  <td className="px-3 py-2 text-[11px] text-rose-200">
                    {REASON_LABELS[item.reason] ?? item.reason}
                  </td>
                  <td className="studio-mono px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    {item.candidateIds.join(", ") || "--"}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-[var(--color-subtle)]">
                    {STAGE_LABELS[item.stage] ?? item.stage}
                  </td>
                </tr>
              ))}
            />
          )}

          {activeTab === "seasons" && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Temporadas AniList varridas</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-white">
                    {simulation.seasons.length} / {simulation.seasonCombosTotal}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Criariam Temporada 1 padrão</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-amber-300">
                    {simulation.wouldCreateDefaultSeasonCount.toLocaleString("pt-BR")}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Temporadas existentes preservadas</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-emerald-300">
                    {simulation.existingSeasonsPreservedCount.toLocaleString("pt-BR")}
                  </div>
                </div>
              </div>

              <PaginatedDryRunTable
                emptyText="Nenhuma temporada da AniList processada ainda."
                headers={["Estação", "Ano", "Páginas Consultadas", "Mídias Listadas", "Mais Páginas"]}
                totalCount={filteredSeasons.length}
                visibleLimit={visibleLimit}
                onLoadMore={() => setVisibleLimit((n) => n + 50)}
                rows={filteredSeasons.slice(0, visibleLimit).map((item) => (
                  <tr key={`${item.season}-${item.year}`} className="hover:bg-white/[0.02]">
                    <td className="studio-mono px-3 py-2 font-semibold text-violet-200">
                      {item.season}
                    </td>
                    <td className="studio-tabular px-3 py-2 text-white">{item.year}</td>
                    <td className="studio-tabular px-3 py-2 text-[var(--color-muted)]">
                      {item.pagesFetched}
                    </td>
                    <td className="studio-tabular px-3 py-2 text-white">
                      {item.mediaCount.toLocaleString("pt-BR")}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-[var(--color-muted)]">
                      {item.hasNextPage ? "Sim (limite/pausa)" : "Concluída"}
                    </td>
                  </tr>
                ))}
              />
            </div>
          )}

          {activeTab === "schedules" && (
            <PaginatedDryRunTable
              emptyText="Nenhuma entrada de calendário identificada ainda."
              headers={["ID Agenda", "Anime ID", "Título", "Episódio", "Exibição (BRT)"]}
              totalCount={filteredSchedules.length}
              visibleLimit={visibleLimit}
              onLoadMore={() => setVisibleLimit((n) => n + 50)}
              rows={filteredSchedules.slice(0, visibleLimit).map((item) => (
                <tr key={item.id} className="hover:bg-white/[0.02]">
                  <td className="studio-mono px-3 py-2 text-[11px] text-indigo-300">{item.id}</td>
                  <td className="studio-mono px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    {item.animeId}
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{item.title}</td>
                  <td className="studio-tabular px-3 py-2 text-white">Ep. {item.episode}</td>
                  <td className="studio-tabular px-3 py-2 text-[11px] text-[var(--color-muted)]">
                    {formatBrt(item.airingAt)}
                  </td>
                </tr>
              ))}
            />
          )}

          {activeTab === "api" && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Requisições HTTP</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-white">
                    {simulation.apiDiagnostics.httpRequestsCount.toLocaleString("pt-BR")}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Rate Limit (Limite)</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-white">
                    {simulation.apiDiagnostics.rateLimitLimit ?? "--"}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Restante (Remaining)</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-sky-300">
                    {simulation.apiDiagnostics.rateLimitRemaining ?? "--"}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Hits HTTP 429</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-amber-300">
                    {simulation.apiDiagnostics.rateLimitHits}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                  <span className="text-[var(--color-muted)]">Retries</span>
                  <div className="studio-tabular mt-1 text-base font-bold text-white">
                    {simulation.apiDiagnostics.retriesCount}
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-[var(--studio-line)] bg-black/20 p-3 text-xs">
                <div className="mb-1.5 flex items-center gap-2 font-semibold text-white">
                  <Database className="size-3.5 text-emerald-400" />
                  <span>Auditoria de Proteção Somente Leitura</span>
                </div>
                <div className="studio-mono flex flex-wrap gap-4 text-[11px] text-[var(--color-muted)]">
                  <span>SELECTs executados: {simulation.readOnlyAudit.selectQueriesCount}</span>
                  <span>Escritas bloqueadas: {simulation.readOnlyAudit.blockedWritesCount}</span>
                  <span>Escritas Redis: {simulation.readOnlyAudit.redisWritesCount}</span>
                  <span>Chamadas Turso: {simulation.readOnlyAudit.tursoSyncCallsCount}</span>
                  {simulation.apiDiagnostics.rateLimitReset ? (
                    <span>Reset rate limit (epoch): {simulation.apiDiagnostics.rateLimitReset}</span>
                  ) : null}
                </div>
              </div>

              {simulation.apiDiagnostics.limitWarnings.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-amber-500/35 bg-amber-950/20 p-3 text-xs text-amber-100">
                  <div className="flex items-center gap-1.5 font-semibold text-amber-200">
                    <AlertTriangle className="size-3.5" />
                    <span>Avisos de Limite de Paginação ({simulation.apiDiagnostics.limitWarnings.length})</span>
                  </div>
                  <ul className="list-disc space-y-1 pl-5 text-[11px]">
                    {simulation.apiDiagnostics.limitWarnings.map((warn, i) => (
                      <li key={i}>{warn}</li>
                    ))}
                  </ul>
                </div>
              )}

              {simulation.apiDiagnostics.graphqlWarnings.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-amber-500/35 bg-amber-950/20 p-3 text-xs text-amber-100">
                  <div className="font-semibold text-amber-200">
                    Avisos GraphQL AniList ({simulation.apiDiagnostics.graphqlWarnings.length})
                  </div>
                  <ul className="list-disc space-y-1 pl-5 text-[11px]">
                    {simulation.apiDiagnostics.graphqlWarnings.map((warn, i) => (
                      <li key={i}>{warn}</li>
                    ))}
                  </ul>
                </div>
              )}

              {simulation.apiDiagnostics.errors.length === 0 ? (
                <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 p-3 text-xs text-emerald-200">
                  <CheckCircle2 className="size-4 text-emerald-400" />
                  <span>Nenhum erro fatal ou falha de etapa registrada na API AniList.</span>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-rose-500/35">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-rose-500/25 bg-rose-950/25 text-[10px] font-semibold tracking-wider text-rose-200 uppercase">
                      <tr>
                        <th className="px-3 py-2">Etapa</th>
                        <th className="px-3 py-2">Página / Temporada</th>
                        <th className="px-3 py-2">HTTP</th>
                        <th className="px-3 py-2">Mensagem</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--studio-line-soft)]">
                      {simulation.apiDiagnostics.errors.map((errItem, idx) => (
                        <tr key={idx} className="hover:bg-white/[0.02]">
                          <td className="studio-mono px-3 py-2 text-[11px] text-rose-200">
                            {errItem.stage}
                          </td>
                          <td className="studio-mono px-3 py-2 text-[11px] text-[var(--color-muted)]">
                            {errItem.season ? `${errItem.season} ` : ""}
                            {errItem.page !== undefined ? `p.${errItem.page}` : "--"}
                          </td>
                          <td className="studio-mono px-3 py-2 text-[11px] text-rose-300">
                            {errItem.status ?? "--"}
                          </td>
                          <td className="px-3 py-2 text-[11px] text-rose-100">
                            {errItem.message}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function PaginatedDryRunTable({
  headers,
  rows,
  totalCount,
  visibleLimit,
  onLoadMore,
  emptyText,
}: {
  headers: string[];
  rows: React.ReactNode[];
  totalCount: number;
  visibleLimit: number;
  onLoadMore: () => void;
  emptyText: string;
}) {
  if (totalCount === 0) {
    return (
      <div className="rounded-xl border border-[var(--studio-line)] bg-black/20 px-4 py-6 text-center text-xs text-[var(--color-muted)]">
        {emptyText}
      </div>
    );
  }

  const remaining = Math.max(0, totalCount - visibleLimit);

  return (
    <div className="space-y-2.5">
      <div className="overflow-x-auto rounded-xl border border-[var(--studio-line)] bg-black/20">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[var(--studio-line)] bg-white/[0.02] text-[10px] font-semibold tracking-wider text-[var(--color-subtle)] uppercase">
            <tr>
              {headers.map((h) => (
                <th key={h} className="px-3 py-2.5">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--studio-line-soft)]">{rows}</tbody>
        </table>
      </div>

      {remaining > 0 && (
        <div className="flex items-center justify-between gap-2 text-xs text-[var(--color-muted)]">
          <span>
            Exibindo {Math.min(visibleLimit, totalCount).toLocaleString("pt-BR")} de{" "}
            {totalCount.toLocaleString("pt-BR")} registros
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onLoadMore}
            className="h-8 border-[var(--studio-line)] bg-black/20 text-xs hover:bg-white/[0.06]"
          >
            Carregar mais {Math.min(50, remaining)}
          </Button>
        </div>
      )}
    </div>
  );
}
