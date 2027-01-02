import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";

const CACHE_TTL_DAYS = 30;
const GATE_LEASE_MINUTES = 15;
const GATE_WAIT_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;

export class KitsuApiGateBusyError extends Error {
  constructor() {
    super("O importador Kitsu está ocupado. Aguarde um momento e tente novamente.");
    this.name = "KitsuApiGateBusyError";
  }
}

export class KitsuAnimeNotFoundError extends Error {
  constructor() {
    super("Anime não encontrado no Kitsu.");
    this.name = "KitsuAnimeNotFoundError";
  }
}

export class KitsuIncompleteRelationsError extends Error {
  readonly incomplete: string[];
  constructor(incomplete: string[]) {
    super("O Kitsu retornou relações incompletas. Nenhuma entidade foi gravada; tente novamente.");
    this.name = "KitsuIncompleteRelationsError";
    this.incomplete = incomplete;
  }
}

export interface KitsuEntityCachePayload {
  anime: { item: unknown; included: unknown[] };
  characters: { data: unknown[]; included: unknown[]; truncated: boolean; incompleteResponse: boolean; maxPagesReachedWithoutEndConfirmation: boolean };
  staff: { data: unknown[]; included: unknown[]; truncated: boolean; incompleteResponse: boolean; maxPagesReachedWithoutEndConfirmation: boolean };
  productions: { data: unknown[]; included: unknown[]; truncated: boolean; incompleteResponse: boolean; maxPagesReachedWithoutEndConfirmation: boolean };
}

interface CacheRow {
  payload: KitsuEntityCachePayload;
  fetched_at: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readFreshCache(kitsuId: number): Promise<KitsuEntityCachePayload | null> {
  const sql = await getHikariAdminSql();
  const [row] = await sql.query<CacheRow>(
    `SELECT "payload", "fetched_at"
     FROM "admin_kitsu_entity_cache"
     WHERE "kitsu_id" = $1
       AND "fetched_at" >= NOW() - ($2::int * INTERVAL '1 day')
     LIMIT 1`,
    [kitsuId, CACHE_TTL_DAYS],
  );
  return row?.payload ?? null;
}

async function acquireGate(token: string): Promise<boolean> {
  const sql = await getHikariAdminSql();
  const rows = await sql.query<{ id: number }>(
    `INSERT INTO "admin_kitsu_api_gate" ("id", "lease_token", "lease_until", "updated_at")
     VALUES (1, $1::uuid, NOW() + ($2::int * INTERVAL '1 minute'), NOW())
     ON CONFLICT ("id") DO UPDATE SET
       "lease_token" = EXCLUDED."lease_token",
       "lease_until" = EXCLUDED."lease_until",
       "updated_at" = NOW()
     WHERE "admin_kitsu_api_gate"."lease_until" IS NULL
        OR "admin_kitsu_api_gate"."lease_until" < NOW()
     RETURNING "id"`,
    [token, GATE_LEASE_MINUTES],
  );
  return rows.length > 0;
}

async function releaseGate(token: string): Promise<void> {
  const sql = await getHikariAdminSql();
  await sql.query(
    `UPDATE "admin_kitsu_api_gate"
     SET "lease_token" = NULL, "lease_until" = NULL, "updated_at" = NOW()
     WHERE "id" = 1 AND "lease_token" = $1::uuid`,
    [token],
  );
}

/**
 * Cache-first, compartilhado entre instâncias. O gate serializa imports
 * administrativos diferentes e impede rajadas simultâneas contra o Kitsu.
 */
export async function getOrFetchKitsuEntityBundle(
  kitsuId: number,
  fetcher: () => Promise<KitsuEntityCachePayload>,
): Promise<{ payload: KitsuEntityCachePayload; cacheHit: boolean }> {
  const cached = await readFreshCache(kitsuId);
  if (cached) return { payload: cached, cacheHit: true };

  const token = crypto.randomUUID();
  const startedAt = Date.now();
  let acquired = false;

  while (!acquired && Date.now() - startedAt < GATE_WAIT_MS) {
    acquired = await acquireGate(token);
    if (!acquired) {
      const appeared = await readFreshCache(kitsuId);
      if (appeared) return { payload: appeared, cacheHit: true };
      await sleep(POLL_INTERVAL_MS);
    }
  }

  if (!acquired) {
    throw new KitsuApiGateBusyError();
  }

  try {
    // Outra instância pode ter preenchido o cache entre a primeira leitura e o gate.
    const secondRead = await readFreshCache(kitsuId);
    if (secondRead) return { payload: secondRead, cacheHit: true };

    const payload = await fetcher();
    const sql = await getHikariAdminSql();
    await sql.query(
      `INSERT INTO "admin_kitsu_entity_cache"
        ("kitsu_id", "payload", "fetched_at", "created_at", "updated_at")
       VALUES ($1, $2::jsonb, NOW(), NOW(), NOW())
       ON CONFLICT ("kitsu_id") DO UPDATE SET
         "payload" = EXCLUDED."payload",
         "fetched_at" = NOW(),
         "updated_at" = NOW()`,
      [kitsuId, JSON.stringify(payload)],
    );
    return { payload, cacheHit: false };
  } finally {
    await releaseGate(token);
  }
}
