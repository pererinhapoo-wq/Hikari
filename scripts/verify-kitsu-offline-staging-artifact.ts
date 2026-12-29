import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { verifyOfflineStagingArtifact } from "../src/lib/kitsu-import/offline-staging-recovery";

function readArg(name: string, fallback?: string): string {
  const prefix = `--${name}=`;
  const value = process.argv.slice(2).find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  const result = value ?? fallback;
  if (!result) throw new Error(`Argumento obrigatório ausente: --${name}=...`);
  return result;
}

async function main(): Promise<void> {
  const artifactDir = resolve(readArg("artifact-dir"));
  const manifest = readArg("manifest", "artifacts/kitsu-offline-four-db-plan/staging-manifest.json");
  const reportPathArg = process.argv.slice(2).find((arg) => arg.startsWith("--report="))?.slice("--report=".length);
  const report = await verifyOfflineStagingArtifact(artifactDir, manifest);
  const serialized = `${JSON.stringify(report, null, 2)}\\n`;
  if (reportPathArg) {
    const reportPath = resolve(reportPathArg);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, serialized, "utf8");
  }
  process.stdout.write(serialized);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`);
  process.exitCode = 1;
});
