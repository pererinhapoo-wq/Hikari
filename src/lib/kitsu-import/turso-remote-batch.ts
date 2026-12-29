import { createClient, type Client, type InStatement } from "@libsql/client/node";
import type { FourDbLogicalName } from "./offline-four-db";

export interface TursoTargetConfig {
  url: string;
  authToken: string;
}

export type FourDbTursoTargetConfig = Record<FourDbLogicalName, TursoTargetConfig>;

const TARGET_NAMES: readonly FourDbLogicalName[] = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
];

/** Validate all four destinations before opening any remote connection. */
export function validateFourDbTursoTargets(
  targets: Partial<Record<FourDbLogicalName, TursoTargetConfig | undefined>>,
): asserts targets is FourDbTursoTargetConfig {
  const urls = new Set<string>();
  for (const name of TARGET_NAMES) {
    const target = targets[name];
    if (!target || !target.url?.trim() || !target.authToken?.trim()) {
      throw new Error(`Credenciais Turso ausentes para ${name}.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(target.url);
    } catch {
      throw new Error(`URL Turso inválida para ${name}.`);
    }
    if (parsed.protocol !== "libsql:" && parsed.protocol !== "https:") {
      throw new Error(`Protocolo não permitido para ${name}: ${parsed.protocol}`);
    }
    const normalized = target.url.trim().replace(/\/$/, "").toLowerCase();
    if (urls.has(normalized)) {
      throw new Error("Os quatro bancos Turso precisam usar URLs distintas.");
    }
    urls.add(normalized);
  }
}

/** Open only the four explicitly supplied targets; never falls back to legacy env vars. */
export function openFourDbTursoClients(
  targets: FourDbTursoTargetConfig,
): Record<FourDbLogicalName, Client> {
  validateFourDbTursoTargets(targets);
  const clients = {} as Record<FourDbLogicalName, Client>;
  try {
    for (const name of TARGET_NAMES) {
      clients[name] = createClient({
        url: targets[name].url,
        authToken: targets[name].authToken,
      });
    }
    return clients;
  } catch (error) {
    for (const client of Object.values(clients)) {
      try {
        client.close();
      } catch {
        // Preserve the original connection error while attempting cleanup.
      }
    }
    throw error;
  }
}

/**
 * Execute one batch in a single explicit write transaction.
 * A thrown statement always triggers rollback; callers must reconcile an
 * uncertain commit result before retrying and must never blindly replay it.
 */
export async function executeTursoBatchAtomically(
  client: Client,
  statements: InStatement[],
): Promise<void> {
  if (statements.length === 0) return;
  const tx = await client.transaction("write");
  let committed = false;
  try {
    for (const statement of statements) {
      await tx.execute(statement);
    }
    await tx.commit();
    committed = true;
  } finally {
    if (!committed) {
      try {
        await tx.rollback();
      } catch {
        // Preserve the original execution/commit error. Reconciliation decides
        // whether a commit with a lost response actually reached the server.
      }
    }
  }
}

export async function closeFourDbTursoClients(
  clients: Partial<Record<FourDbLogicalName, Client>>,
): Promise<void> {
  const results = await Promise.allSettled(
    Object.values(clients).filter((client): client is Client => Boolean(client)).map((client) => client.close()),
  );
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `Falha ao fechar ${failures.length} conexão(ões) Turso.`,
    );
  }
}
