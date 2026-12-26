import { createClient, type Client, type InArgs, type InStatement, type ResultSet } from "@libsql/client/web";

export type TursoEntitiesEnv = Record<string, string | undefined>;

export interface TursoEntitiesConfig {
  configured: boolean;
  reason: "ok" | "missing_both" | "missing_url" | "missing_token" | "invalid_url" | "unsupported_protocol";
  url?: string;
  authToken?: string;
}

let cached: { fingerprint: string; client: Client } | null = null;

export function readTursoEntitiesConfig(envOverride?: TursoEntitiesEnv): TursoEntitiesConfig {
  if (typeof window !== "undefined" && !envOverride) {
    return { configured: false, reason: "missing_both" };
  }
  const env = envOverride ?? (typeof process !== "undefined" ? process.env : {});
  const url = env.TURSO_ENTITIES_DATABASE_URL?.trim() ?? "";
  const authToken = env.TURSO_ENTITIES_AUTH_TOKEN?.trim() ?? "";
  if (!url && !authToken) return { configured: false, reason: "missing_both" };
  if (!url) return { configured: false, reason: "missing_url" };
  if (!authToken) return { configured: false, reason: "missing_token" };
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { configured: false, reason: "invalid_url" }; }
  if (!["libsql:", "https:", "http:"].includes(parsed.protocol.toLowerCase())) {
    return { configured: false, reason: "unsupported_protocol" };
  }
  return { configured: true, reason: "ok", url, authToken };
}

export function getTursoEntitiesClient(options?: {
  envOverride?: TursoEntitiesEnv;
  clientOverride?: Client | null;
}): Client | null {
  if (options?.clientOverride !== undefined) return options.clientOverride;
  const config = readTursoEntitiesConfig(options?.envOverride);
  if (!config.configured || !config.url || !config.authToken) return null;
  const url = config.url.startsWith("libsql://") ? `https://${config.url.slice("libsql://".length)}` : config.url;
  const fingerprint = url;
  if (!options?.envOverride && cached?.fingerprint === fingerprint) return cached.client;
  const client = createClient({ url, authToken: config.authToken });
  if (!options?.envOverride) cached = { fingerprint, client };
  return client;
}

export function requireTursoEntitiesClient(options?: {
  envOverride?: TursoEntitiesEnv;
  clientOverride?: Client | null;
}): Client {
  const client = getTursoEntitiesClient(options);
  if (!client) {
    const config = readTursoEntitiesConfig(options?.envOverride);
    throw new Error(`Turso hikari-entities is not configured (${config.reason}).`);
  }
  return client;
}

export function resetTursoEntitiesClientForTests(): void {
  try { cached?.client.close(); } catch { /* ignore test cleanup errors */ }
  cached = null;
}

export async function executeTursoEntitiesQuery(
  sql: string,
  args: InArgs = [],
  options?: { envOverride?: TursoEntitiesEnv; clientOverride?: Client | null },
): Promise<ResultSet> {
  return requireTursoEntitiesClient(options).execute({ sql, args });
}

export async function executeTursoEntitiesBatch(
  statements: ReadonlyArray<InStatement>,
  options?: { envOverride?: TursoEntitiesEnv; clientOverride?: Client | null; mode?: "write" | "read" | "deferred" },
): Promise<ResultSet[]> {
  return requireTursoEntitiesClient(options).batch(
    statements.map((statement) => typeof statement === "string" ? { sql: statement, args: [] } : { sql: statement.sql, args: statement.args ?? [] }),
    options?.mode ?? "write",
  );
}

export async function pingTursoEntities(options?: {
  envOverride?: TursoEntitiesEnv;
  clientOverride?: Client | null;
}): Promise<{ ok: boolean; reason?: string }> {
  try {
    const result = await executeTursoEntitiesQuery("SELECT 1 AS ok", [], options);
    return { ok: Number(result.rows[0]?.ok) === 1 };
  } catch (error) {
    const config = readTursoEntitiesConfig(options?.envOverride);
    return { ok: false, reason: config.configured ? "connection_error" : config.reason };
  }
}
