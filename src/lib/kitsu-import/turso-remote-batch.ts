import { createClient, type Client, type InStatement, type InValue } from "@libsql/client/node";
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

/** Return the normalized host only; credentials and URL paths are never persisted. */
export function getTursoTargetHostname(rawUrl: string): string {
  const url = rawUrl.trim();
  const parsed = new URL(url.startsWith("libsql://") ? `https://${url.slice("libsql://".length)}` : url);
  return parsed.hostname.toLowerCase();
}

/** Validate all four destinations before opening any remote connection. */
export function validateFourDbTursoTargets(
  targets: Partial<Record<FourDbLogicalName, TursoTargetConfig | undefined>>,
): asserts targets is FourDbTursoTargetConfig {
  const urls = new Set<string>();
  const hostnames = new Set<string>();
  for (const name of TARGET_NAMES) {
    const target = targets[name];
    if (!target || !target.url?.trim() || !target.authToken?.trim()) {
      throw new Error(`Credenciais Turso ausentes para ${name}.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(target.url.startsWith("libsql://")
        ? `https://${target.url.slice("libsql://".length)}`
        : target.url);
    } catch {
      throw new Error(`URL Turso inválida para ${name}.`);
    }
    if (parsed.protocol !== "libsql:" && parsed.protocol !== "https:") {
      throw new Error(`Protocolo não permitido para ${name}: ${parsed.protocol}`);
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname.endsWith(".turso.io")) {
      throw new Error(`Hostname fora do domínio Turso esperado para ${name}: ${hostname}.`);
    }
    if (hostname !== name && !hostname.startsWith(`${name}-`)) {
      throw new Error(`Hostname do destino não identifica ${name}: ${hostname}.`);
    }
    const normalized = target.url.trim().replace(/\\/$/, "").toLowerCase();
    if (urls.has(normalized)) {
      throw new Error("Os quatro bancos Turso precisam usar URLs distintas.");
    }
    if (hostnames.has(hostname)) {
      throw new Error("Os quatro bancos Turso precisam usar hostnames distintos.");
    }
    urls.add(normalized);
    hostnames.add(hostname);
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



/** Primary keys for every INSERT emitted by the offline four-database planner. */
const INSERT_PRIMARY_KEYS: Readonly<Record<string, readonly string[]>> = {
  catalog_anime: ["id"], anime_alias: ["anime_id", "alias_norm"],
  catalog_anime_id_alias: ["old_id"], catalog_character: ["id"],
  catalog_studio: ["id"], catalog_company: ["id"], catalog_person: ["id"],
  anime_character: ["animeId", "characterId"],
  character_voice_actor: ["animeId", "characterId", "personId", "language"],
  anime_studio: ["animeId", "studioId"], anime_company: ["animeId", "companyId", "role"],
  anime_staff: ["animeId", "personId", "role"], catalog_season: ["animeId", "number"],
  catalog_episode: ["id"], public_anime_projection: ["anime_id"],
  public_anime_alias_projection: ["old_id"], public_episode_projection: ["episode_id"],
};

interface ParsedInsert { table: string; columns: string[]; args: InValue[]; }

function parseOfflineInsert(statement: InStatement): ParsedInsert {
  if (typeof statement === "string") throw new Error("Reconciliação aceita somente INSERT parametrizado.");
  const match = /^\s*INSERT\s+INTO\s+"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)\s*;?\s*$/i.exec(statement.sql);
  if (!match) throw new Error("Formato SQL não suportado para reconciliação de lote.");
  const table = match[1]!;
  const columns = match[2]!.split(",").map((column) => column.trim().replace(/^"|"$/g, ""));
  const valueTokens = match[3]!.split(",").map((value) => value.trim());
  const rawArgs = statement.args ?? [];
  if (!Array.isArray(rawArgs)) throw new Error("Reconciliação aceita somente parâmetros posicionais.");
  const suppliedArgs = rawArgs as InValue[];
  if (!INSERT_PRIMARY_KEYS[table] || columns.length === 0 || columns.length !== valueTokens.length ||
      new Set(columns).size !== columns.length ||
      columns.some((column) => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column))) {
    throw new Error("INSERT não reconhecido ou incompleto para reconciliação: " + table + ".");
  }
  const args: InValue[] = [];
  let argIndex = 0;
  for (const token of valueTokens) {
    if (token === "?") {
      if (argIndex >= suppliedArgs.length) throw new Error("Parâmetros insuficientes na reconciliação.");
      args.push(suppliedArgs[argIndex++]);
    } else if (/^NULL$/i.test(token)) {
      args.push(null);
    } else if (/^-?\d+(?:\.\d+)?$/.test(token)) {
      args.push(Number(token));
    } else {
      throw new Error("Literal SQL não suportado na reconciliação.");
    }
  }
  if (argIndex !== suppliedArgs.length) throw new Error("Parâmetros excedentes na reconciliação.");
  if (INSERT_PRIMARY_KEYS[table]!.some((key) => !columns.includes(key))) {
    throw new Error("Chave primária ausente no INSERT de " + table + ".");
  }
  return { table, columns, args };
}

function valuesEqual(actual: unknown, expected: unknown): boolean {
  if (actual == null || expected == null) return actual == null && expected == null;
  if (typeof actual === "bigint" || typeof expected === "bigint") {
    try { return BigInt(actual as string | number | bigint) === BigInt(expected as string | number | bigint); }
    catch { return false; }
  }
  if (actual instanceof Uint8Array || expected instanceof Uint8Array) {
    if (!(actual instanceof Uint8Array) || !(expected instanceof Uint8Array) || actual.length !== expected.length) return false;
    return actual.every((value, index) => value === expected[index]);
  }
  return Object.is(actual, expected);
}

/** Read-only reconciliation: partial, conflicting, unsupported or unreadable batches pause. */
export async function reconcileTursoBatch(
  client: Client,
  statements: InStatement[],
): Promise<"committed" | "not_committed" | "unknown"> {
  if (statements.length === 0) return "committed";
  try {
    let found = 0;
    for (const statement of statements) {
      const parsed = parseOfflineInsert(statement);
      const keys = INSERT_PRIMARY_KEYS[parsed.table]!;
      const keyArgs = keys.map((key) => parsed.args[parsed.columns.indexOf(key)]);
      const where = keys.map((key) => '"' + key + '" = ?').join(" AND ");
      const selected = parsed.columns.map((column) => '"' + column + '"').join(", ");
      const result = await client.execute({
        sql: "SELECT " + selected + ' FROM "' + parsed.table + '" WHERE ' + where + " LIMIT 2",
        args: keyArgs,
      });
      if (result.rows.length === 0) continue;
      if (result.rows.length !== 1) return "unknown";
      found += 1;
      const row = result.rows[0]!;
      for (let index = 0; index < parsed.columns.length; index += 1) {
        if (!valuesEqual(row[parsed.columns[index]!], parsed.args[index])) return "unknown";
      }
    }
    if (found === statements.length) return "committed";
    if (found === 0) return "not_committed";
    return "unknown";
  } catch {
    return "unknown";
  }
}
