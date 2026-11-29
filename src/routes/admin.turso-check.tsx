import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Loader2,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  StudioPageHeader,
  StudioPanel,
} from "@/components/admin/studio-ui";
import { Button } from "@/components/ui/button";
import { getBearerToken } from "@/lib/auth/client";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/admin/turso-check")({
  component: AdminTursoCheckPage,
});

interface SafeTursoCheckUiResult {
  ok: boolean;
  status: string;
  latencyMs: number;
  selectResult?: number;
  reason?: string;
  checkedAt: string;
}

const STATUS_LABELS: Record<string, string> = {
  ok: "Conectado com sucesso (SELECT 1 AS ok = 1)",
  unconfigured: "Variáveis do Turso não configuradas no ambiente",
  invalid_config: "Configuração do Turso inválida",
  unauthorized: "Autenticação rejeitada pelo Turso",
  timeout: "Tempo limite excedido (2.500 ms)",
  connection_error: "Falha ao conectar no endpoint do Turso",
};

function AdminTursoCheckPage() {
  const [isRunning, setIsRunning] = useState(false);
  const [httpStatus, setHttpStatus] = useState<number | null>(null);
  const [result, setResult] = useState<SafeTursoCheckUiResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleRunTest = async () => {
    if (isRunning) return;
    setIsRunning(true);
    setErrorMessage(null);

    try {
      const token = getBearerToken();
      const res = await fetch("/api/admin/turso-check", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: "{}",
      });

      setHttpStatus(res.status);
      const json = (await res.json().catch(() => null)) as
        | (SafeTursoCheckUiResult & { error?: string })
        | null;

      if (!res.ok) {
        const msg =
          json?.error ||
          `Falha HTTP ${res.status} ao executar verificação do Turso.`;
        setErrorMessage(msg);
        setResult(null);
        toast.error(msg);
        return;
      }

      if (json) {
        setResult(json);
        if (json.ok) {
          toast.success(
            `Turso respondeu SELECT 1 = ${json.selectResult ?? 1} em ${json.latencyMs}ms.`,
          );
        } else {
          toast.error(STATUS_LABELS[json.status] || "Teste do Turso falhou.");
        }
      }
    } catch {
      const msg = "Erro de rede ao acionar a verificação administrativa.";
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setIsRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      <StudioPageHeader
        kicker="Etapa 2.1 — Verificação Temporária"
        title="Teste Real do Turso (Production)"
        description="Endpoint administrativo temporário para validar a conectividade do Turso via SELECT 1 AS ok usando exclusivamente as variáveis de ambiente do servidor."
        backTo="/admin"
      />

      <StudioPanel
        title="Diagnóstico Somente Leitura"
        description="Executa exclusivamente SELECT 1 AS ok com timeout máximo de 2.500 ms. Nenhuma tabela, escrita ou alteração no Neon é realizada."
        icon={<Database className="h-4 w-4 text-emerald-400" />}
      >
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-4 text-xs text-zinc-300">
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>
              Rota protegida por sessão administrativa, validação de origem
              same-origin/CSRF, limite de frequência e{" "}
              <code className="text-zinc-100">Cache-Control: no-store</code>.
            </span>
          </div>

          <div>
            <Button
              type="button"
              onClick={handleRunTest}
              disabled={isRunning}
              className="gap-2"
            >
              {isRunning ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Testando conexão...
                </>
              ) : (
                <>
                  <Database className="h-4 w-4" />
                  Executar teste real (SELECT 1)
                </>
              )}
            </Button>
          </div>

          {errorMessage && (
            <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <p className="font-medium">
                  Requisição bloqueada{httpStatus ? ` (HTTP ${httpStatus})` : ""}
                </p>
                <p className="mt-1 text-xs text-amber-100/90">{errorMessage}</p>
              </div>
            </div>
          )}

          {result && (
            <div
              className={cn(
                "space-y-3 rounded-lg border p-4 text-sm",
                result.ok
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-100",
              )}
            >
              <div className="flex items-center gap-2 font-medium">
                {result.ok ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                ) : (
                  <XCircle className="h-5 w-5 text-rose-400" />
                )}
                <span>
                  {STATUS_LABELS[result.status] || `Status: ${result.status}`}
                </span>
              </div>

              <dl className="grid grid-cols-1 gap-3 pt-1 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded border border-white/10 bg-black/25 p-3">
                  <dt className="text-zinc-400">ok</dt>
                  <dd className="mt-1 font-mono text-sm text-white">
                    {String(result.ok)}
                  </dd>
                </div>
                <div className="rounded border border-white/10 bg-black/25 p-3">
                  <dt className="text-zinc-400">status</dt>
                  <dd className="mt-1 font-mono text-sm text-white">
                    {result.status}
                  </dd>
                </div>
                <div className="rounded border border-white/10 bg-black/25 p-3">
                  <dt className="flex items-center gap-1 text-zinc-400">
                    <Clock className="h-3.5 w-3.5" />
                    latencyMs
                  </dt>
                  <dd className="mt-1 font-mono text-sm text-white">
                    {result.latencyMs} ms
                  </dd>
                </div>
                <div className="rounded border border-white/10 bg-black/25 p-3">
                  <dt className="text-zinc-400">
                    {result.ok ? "selectResult" : "reason"}
                  </dt>
                  <dd className="mt-1 font-mono text-sm text-white">
                    {result.ok
                      ? String(result.selectResult ?? 1)
                      : (result.reason ?? "-")}
                  </dd>
                </div>
              </dl>

              <p className="text-[11px] text-zinc-400">
                Verificado em: {result.checkedAt}
              </p>
            </div>
          )}
        </div>
      </StudioPanel>
    </div>
  );
}
