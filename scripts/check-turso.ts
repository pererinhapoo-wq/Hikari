import {
  getTursoConfigStatus,
  pingTurso,
} from "../src/lib/turso";

async function main(): Promise<void> {
  const status = getTursoConfigStatus();
  console.log("[turso:check] config status:", JSON.stringify(status));

  const ping = await pingTurso();
  console.log("[turso:check] ping result:", JSON.stringify(ping));

  if (!ping.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(
    "[turso:check] unexpected failure:",
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
