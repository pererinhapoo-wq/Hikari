import {
  getTursoSplitActivationState,
} from "../src/lib/turso-catalog-config";
import {
  runTursoSplitInitialLoad,
} from "../src/lib/turso-split-initial-load.server";

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function readIntFlag(
  args: readonly string[],
  prefix: string,
): number | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  if (!match) return undefined;
  const parsed = Number(match.slice(prefix.length));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const execute = hasFlag(args, "--execute");
  const confirmed = hasFlag(args, "--confirm-target=hikari-split");
  const includePublicRead = !hasFlag(args, "--skip-public-read");
  const reconcilePublicRead = hasFlag(args, "--reconcile-public-read");
  const updateDivergent = hasFlag(args, "--update-divergent");
  const includeUnpublishedEpisodes = hasFlag(args, "--include-unpublished");
  const batchSize = readIntFlag(args, "--batch-size=");

  if (execute && !confirmed) {
    console.error(
      "[turso-split:initial-load] Execução exige --confirm-target=hikari-split explícito. Use --dry-run primeiro.",
    );
    process.exitCode = 1;
    return;
  }

  const adminEnabled =
    process.env.HIKARI_ADMIN_DB_ENABLED?.trim().toLowerCase() === "true";
  if (!adminEnabled || !process.env.HIKARI_ADMIN_DATABASE_URL?.trim()) {
    console.error(
      "[turso-split:initial-load] HIKARI_ADMIN_DB_ENABLED=true e HIKARI_ADMIN_DATABASE_URL são obrigatórios (fonte oficial). Sem fallback para DATABASE_URL ou Turso legado.",
    );
    process.exitCode = 1;
    return;
  }

  const activation = getTursoSplitActivationState();
  const report = await runTursoSplitInitialLoad({
    mode: execute ? "execute" : "dry_run",
    includeUnpublishedEpisodes,
    includePublicRead,
    reconcilePublicRead,
    updateDivergent,
    batchSize,
  });

  // Nunca imprime URLs de vídeo, tokens ou credenciais; apenas contagens, campos divergentes e status.
  console.log(
    JSON.stringify(
      {
        script: "turso-split:initial-load",
        activationState: activation,
        report,
      },
      null,
      2,
    ),
  );

  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(
    "[turso-split:initial-load] falha inesperada:",
    err instanceof Error ? err.name : "erro_desconhecido",
  );
  process.exitCode = 1;
});
