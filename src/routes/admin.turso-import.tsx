import { createFileRoute } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Database, FileCheck2, FileUp, Loader2, ShieldCheck, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { StudioPageHeader, StudioPanel } from "@/components/admin/studio-ui";

export const Route = createFileRoute("/admin/turso-import")({
  component: AdminTursoImportPage,
});

const MAX_FILE_BYTES = 256 * 1024 * 1024;

const DATABASES = [
  {
    key: "catalog",
    fileName: "catalog.db",
    title: "Catálogo",
    destination: "hikari-catalog",
    tables: ["_turso_migrations", "catalog_anime", "anime_alias", "catalog_anime_id_alias", "catalog_anime_fts"],
  },
  {
    key: "entities",
    fileName: "entities.db",
    title: "Entidades",
    destination: "hikari-entities",
    tables: ["_turso_migrations", "catalog_character", "catalog_person", "catalog_studio", "catalog_company", "anime_character", "character_voice_actor", "anime_staff", "anime_studio", "anime_company"],
  },
  {
    key: "episodes",
    fileName: "episodes.db",
    title: "Episódios",
    destination: "hikari-episodes",
    tables: ["_turso_migrations", "catalog_season", "catalog_episode", "episode_sources"],
  },
  {
    key: "public-read",
    fileName: "public-read.db",
    title: "Leitura pública",
    destination: "hikari-public-read",
    tables: ["_turso_migrations", "public_anime_projection", "public_anime_alias_projection", "public_episode_projection"],
  },
] as const;

type DatabaseKey = (typeof DATABASES)[number]["key"];
type TableSummary = { name: string; rows: number; columns: Array<{ name: string; type: string; notNull: boolean; primaryKey: boolean; defaultValue: unknown }> };
type ValidationResult = {
  id: string;
  ok: boolean;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  schemaSha256: string;
  integrity: string;
  foreignKeyViolations: number;
  objects: Array<{ type: string; name: string; table: string; sql: string | null }>;
  tables: TableSummary[];
  missingTables: string[];
  error?: string;
};

type SelectedFile = { file: File; result?: ValidationResult; error?: string };

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function validateFile(file: File, expectedTables: string[]): Promise<ValidationResult> {
  return new Promise(async (resolve, reject) => {
    const worker = new Worker(new URL("../workers/sqlite-validation.worker.ts", import.meta.url), { type: "module" });
    const id = crypto.randomUUID();
    worker.onmessage = (event: MessageEvent<ValidationResult>) => {
      worker.terminate();
      if (event.data.id !== id) {
        reject(new Error("Resposta de validação incompatível."));
        return;
      }
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data);
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(event.message || "Falha no processamento SQLite."));
    };
    try {
      const buffer = await file.arrayBuffer();
      worker.postMessage({ id, fileName: file.name, buffer, expectedTables }, [buffer]);
    } catch (error) {
      worker.terminate();
      reject(error);
    }
  });
}

function AdminTursoImportPage() {
  const [files, setFiles] = useState<Partial<Record<DatabaseKey, SelectedFile>>>({});
  const [validating, setValidating] = useState(false);
  const [validated, setValidated] = useState(false);
  const [checkingTargets, setCheckingTargets] = useState(false);
  const [targetCheck, setTargetCheck] = useState<{ key: string; database: string; connected: boolean; objects: Array<{ type: string; name: string }> }[] | null>(null);
  const inputRefs = useRef<Partial<Record<DatabaseKey, HTMLInputElement | null>>>({});

  const allSelected = DATABASES.every((db) => files[db.key]?.file);
  const allValid = DATABASES.every((db) => files[db.key]?.result?.ok);

  function selectFile(key: DatabaseKey, file?: File) {
    if (!file) return;
    const expected = DATABASES.find((db) => db.key === key)!;
    setValidated(false);
    setTargetCheck(null);
    if (file.name.toLowerCase() !== expected.fileName) {
      setFiles((current) => ({ ...current, [key]: { file, error: `Nome incorreto. Selecione exatamente ${expected.fileName}.` } }));
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFiles((current) => ({ ...current, [key]: { file, error: "Arquivo excede o limite local de 256 MiB." } }));
      return;
    }
    setFiles((current) => ({ ...current, [key]: { file } }));
  }

  async function validateAll() {
    if (!allSelected || validating) return;
    setValidating(true);
    setValidated(false);
    const next: Partial<Record<DatabaseKey, SelectedFile>> = { ...files };
    try {
      const invalidSelection = DATABASES.find((db) => files[db.key]?.error);
      if (invalidSelection) {
        throw new Error(files[invalidSelection.key]?.error || `Arquivo inválido: ${invalidSelection.fileName}`);
      }
      for (const db of DATABASES) {
        const selected = next[db.key];
        if (!selected?.file || selected.error) continue;
        try {
          const result = await validateFile(selected.file, [...db.tables]);
          next[db.key] = { file: selected.file, result };
          setFiles({ ...next });
          if (!result.ok) {
            throw new Error(`${db.fileName}: ${result.missingTables.length ? `faltam tabelas: ${result.missingTables.join(", ")}` : `há ${result.foreignKeyViolations} violações de chave estrangeira`}.`);
          }
        } catch (error) {
          next[db.key] = { file: selected.file, error: error instanceof Error ? error.message : String(error) };
          setFiles({ ...next });
          throw error;
        }
      }
      setValidated(true);
      toast.success("Os quatro arquivos passaram na validação local de integridade.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Falha na validação dos arquivos.");
    } finally {
      setValidating(false);
    }
  }

  async function checkRemoteTargets() {
    if (!validated || !allValid || checkingTargets) return;
    setCheckingTargets(true);
    setTargetCheck(null);
    try {
      const response = await fetch("/api/admin/turso-import/preflight", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const payload = await response.json() as { error?: string; targets?: { key: string; database: string; connected: boolean; objects: Array<{ type: string; name: string }> }[] };
      if (!response.ok || !payload.targets || payload.targets.length !== 4 || payload.targets.some((target) => !target.connected)) {
        throw new Error(payload.error || "Um ou mais bancos Turso não responderam corretamente.");
      }
      setTargetCheck(payload.targets);
      toast.success("Conexão confirmada nos quatro bancos Turso. Nenhum dado foi alterado.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Falha ao conferir os destinos Turso.");
    } finally {
      setCheckingTargets(false);
    }
  }

  function resetFiles() {
    setFiles({});
    setValidated(false);
    setTargetCheck(null);
    for (const input of Object.values(inputRefs.current)) if (input) input.value = "";
  }

  return (
    <div className="space-y-6">
      <StudioPageHeader
        kicker="Administração • Turso"
        title="Preparar importação dos quatro bancos"
        description="Selecione os quatro arquivos SQLite. A validação acontece localmente no navegador, sem enviar arquivos ou executar gravações no Turso."
        backTo="/admin"
      />

      <StudioPanel
        title="Arquivos e destinos"
        description="Cada arquivo possui um destino fixo. O nome é conferido para impedir que um banco seja associado ao destino errado."
        icon={<Database className="size-4" />}
      >
        <div className="space-y-3">
          {DATABASES.map((db) => {
            const selected = files[db.key];
            const result = selected?.result;
            return (
              <div key={db.key} className="rounded-xl border border-[var(--studio-line)] bg-[var(--studio-panel-alt)] p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-white">{db.title}</p>
                    <p className="mt-1 font-mono text-[11px] text-[var(--color-subtle)]">{db.fileName} → {db.destination}</p>
                    {selected && <p className="mt-1 text-[11px] text-[var(--color-muted)]">{selected.file.name} • {formatBytes(selected.file.size)}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    {result?.ok ? <CheckCircle2 className="size-4 text-emerald-400" /> : selected?.error ? <XCircle className="size-4 text-rose-400" /> : <FileUp className="size-4 text-violet-300" />}
                    <Button type="button" size="sm" variant="outline" onClick={() => inputRefs.current[db.key]?.click()} disabled={validating}>
                      Selecionar arquivo
                    </Button>
                    <input
                      ref={(node) => { inputRefs.current[db.key] = node; }}
                      type="file"
                      accept=".db,.sqlite,application/vnd.sqlite3"
                      className="hidden"
                      onChange={(event) => selectFile(db.key, event.target.files?.[0])}
                    />
                  </div>
                </div>
                {selected?.error && <p className="mt-3 text-xs text-rose-300">{selected.error}</p>}
                {result && (
                  <div className="mt-3 grid gap-2 text-[11px] sm:grid-cols-2">
                    <p className="text-emerald-300">Integridade SQLite: {result.integrity}</p>
                    <p className={result.foreignKeyViolations === 0 ? "text-emerald-300" : "text-rose-300"}>Violações FK: {result.foreignKeyViolations}</p>
                    <p className="break-all text-[var(--color-muted)]">SHA-256: {result.sha256}</p>
                    <p className="break-all text-[var(--color-muted)]">Schema SHA-256: {result.schemaSha256}</p>
                    <p className="text-[var(--color-muted)]">Tabelas detectadas: {result.tables.length} • Objetos SQL: {result.objects.length}</p>
                    <p className="text-[var(--color-muted)]">Linhas somadas: {result.tables.reduce((sum, table) => sum + table.rows, 0).toLocaleString("pt-BR")}</p>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          <Button type="button" onClick={() => void validateAll()} disabled={!allSelected || validating}>
            {validating ? <><Loader2 className="mr-2 size-4 animate-spin" />Validando arquivos...</> : <><ShieldCheck className="mr-2 size-4" />Validar os quatro arquivos</>}
          </Button>
          <Button type="button" variant="outline" onClick={resetFiles} disabled={validating || checkingTargets}>Limpar seleção</Button>
          <Button type="button" variant="secondary" onClick={() => void checkRemoteTargets()} disabled={!validated || !allValid || checkingTargets}>
            {checkingTargets ? <><Loader2 className="mr-2 size-4 animate-spin" />Conferindo Turso...</> : <><Database className="mr-2 size-4" />Conferir os quatro bancos Turso</>}
          </Button>
        </div>
      </StudioPanel>

      <StudioPanel
        title="O que esta etapa verifica"
        description="Nenhuma operação remota de escrita é executada nesta tela."
        icon={<FileCheck2 className="size-4" />}
      >
        <ul className="space-y-2 text-xs text-[var(--color-muted)]">
          <li>• Cabeçalho SQLite, PRAGMA integrity_check e PRAGMA foreign_key_check.</li>
          <li>• Mapeamento fixo dos quatro arquivos, tabelas esperadas, colunas, contagens e objetos SQL.</li>
          <li>• SHA-256 individual dos arquivos e fingerprint do schema.</li>
          <li>• Os arquivos são processados um por vez em Web Worker e permanecem no dispositivo.</li>
        </ul>
        <div className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-100">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-300" />
          <p>Depois da validação local, a conferência remota verifica a conexão e lê os objetos SQL dos quatro destinos. Essa etapa é somente leitura; a gravação dos arquivos será liberada apenas após a compatibilidade do schema ser confirmada.</p>
        </div>
        {validated && allValid && (
          <p className="mt-4 text-xs font-medium text-emerald-300">Validação local concluída. Nenhum arquivo foi enviado e nenhum banco foi alterado.</p>
        )}
        {targetCheck && (
          <div className="mt-4 space-y-2 rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-3">
            <p className="text-xs font-semibold text-emerald-300">Conexão confirmada — 4/4 destinos</p>
            {targetCheck.map((target) => (
              <div key={target.key} className="flex items-center justify-between gap-3 text-xs">
                <span className="font-mono text-[var(--color-muted)]">{target.database}</span>
                <span className="text-emerald-300">{target.objects.length} objetos SQL • conectado</span>
              </div>
            ))}
            <p className="pt-1 text-[11px] text-[var(--color-muted)]">Consulta somente leitura. Nenhuma tabela, linha ou migration foi modificada.</p>
          </div>
        )}
      </StudioPanel>
    </div>
  );
}
