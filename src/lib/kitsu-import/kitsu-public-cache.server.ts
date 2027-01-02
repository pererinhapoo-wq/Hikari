import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";

const FRESH_TTL_HOURS = 6;
const STALE_TTL_DAYS = 30;
const MIN_GLOBAL_INTERVAL_MS = 1_000;
const LEASE_MS = 30_000;
const WAIT_MS = 25_000;
const POLL_MS = 400;
const REQUEST_TIMEOUT_MS = 12_000;

type CacheRow<T> = { payload: T; fetched_at: string };
type GateRow = { lease_token: string | null; lease_until: string | null; next_request_at: string | null; cooldown_until: string | null };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cacheKey(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (normalized.length > 1800 || /[\r\n]/.test(normalized)) {
    throw new Error("Caminho Kitsu inválido.");
  }
  return normalized;
}

async function readCache<T>(path: string, freshOnly: boolean): Promise<T | null> {
  const sql = await getHikariAdminSql();
  const ttl = freshOnly
    ? `NOW() - (${FRESH_TTL_HOURS}::int * INTERVAL '1 hour')`
    : `NOW() - (${STALE_TTL_DAYS}::int * INTERVAL '1 day')`;
  const [row] = await sql.query<CacheRow<T>>(
    `SELECT "payload", "fetched_at" FROM "hikari_kitsu_api_cache"
     WHERE "cache_key" = $1 AND "fetched_at" >= ${ttl} LIMIT 1`,
    [path],
  );
  return row?.payload ?? null;
}

async function acquireGate(token: string): Promise<boolean> {
  const sql = await getHikariAdminSql();
  const rows = await sql.query<{ id: number }>(
    `INSERT INTO "hikari_kitsu_api_control"
       ("id", "lease_token", "lease_until", "next_request_at", "cooldown_until", "updated_at")
     VALUES (1, $1::uuid, NOW() + ($2::int * INTERVAL '1 millisecond'), NOW(), NULL, NOW())
     ON CONFLICT ("id") DO UPDATE SET
       "lease_token" = EXCLUDED."lease_token",
       "lease_until" = EXCLUDED."lease_until",
       "updated_at" = NOW()
     WHERE "hikari_kitsu_api_control"."lease_until" IS NULL
        OR "hikari_kitsu_api_control"."lease_until" < NOW()
     RETURNING "id"`,
    [token, LEASE_MS],
  );
  return rows.length > 0;
}

async function waitForGlobalSlot(): Promise<void> {
  const sql = await getHikariAdminSql();
  const [row] = await sql.query<GateRow>(
    `UPDATE "hikari_kitsu_api_control"
     SET "next_request_at" = GREATEST(
       COALESCE("next_request_at", NOW()),
       NOW()
     ) + ($1::int * INTERVAL '1 millisecond'),
     "updated_at" = NOW()
     WHERE "id" = 1
       AND ("cooldown_until" IS NULL OR "cooldown_until" <= NOW())
     RETURNING "next_request_at", "cooldown_until", "lease_token", "lease_until"`,
    [MIN_GLOBAL_INTERVAL_MS],
  );
  if (!row) {
    const [control] = await sql.query<GateRow>(
      `SELECT "next_request_at", "cooldown_until", "lease_token", "lease_until"
       FROM "hikari_kitsu_api_control" WHERE "id" = 1 LIMIT 1`,
    );
    if (!control) throw new Error("Controle global do Kitsu indisponível.");
    const cooldownAt = control.cooldown_until
      ? new Date(control.cooldown_until).getTime()
      : 0;
    if (cooldownAt > Date.now()) {
      throw new Error("Kitsu em pausa global após limite temporário; tente novamente mais tarde.");
    }
    throw new Error("Não foi possível reservar um intervalo global do Kitsu.");
  }
  const slotAt = new Date(row.next_request_at ?? Date.now()).getTime() - MIN_GLOBAL_INTERVAL_MS;
  const wait = slotAt - Date.now();
  if (wait > 0) await sleep(wait);
}

async function releaseGate(token: string): Promise<void> {
  const sql = await getHikariAdminSql();
  await sql.query(
    `UPDATE "hikari_kitsu_api_control"
     SET "lease_token" = NULL, "lease_until" = NULL, "updated_at" = NOW()
     WHERE "id" = 1 AND "lease_token" = $1::uuid`,
    [token],
  );
}

async function setCooldown(token: string, retryAfterMs: number): Promise<void> {
  const sql = await getHikariAdminSql();
  await sql.query(
    `UPDATE "hikari_kitsu_api_control"
     SET "cooldown_until" = GREATEST(COALESCE("cooldown_until", NOW()), NOW() + ($2::int * INTERVAL '1 millisecond')),
         "updated_at" = NOW()
     WHERE "id" = 1 AND "lease_token" = $1::uuid`,
    [token, Math.max(1_000, Math.min(retryAfterMs, 300_000))],
  );
}

function retryAfterMs(value: string | null): number {
  if (!value) return 60_000;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(300_000, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(1_000, Math.min(300_000, date - Date.now())) : 60_000;
}

async function fetchKitsuJson<T>(path: string, token: string): Promise<T> {
  await waitForGlobalSlot();
  const url = /^https:\/\//i.test(path)
    ? new URL(path)
    : new URL(`https://kitsu.io/api/edge${path.startsWith("/") ? path : `/${path}`}`);
  if (url.origin !== "https://kitsu.io" || !url.pathname.startsWith("/api/edge/")) {
    throw new Error("Destino Kitsu inválido.");
  }
  const response = await fetch(url, {
    headers: { Accept: "application/vnd.api+json", "User-Agent": "Hikari/1.0" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 429) {
    await setCooldown(token, retryAfterMs(response.headers.get("retry-after")));
    throw new Error("Kitsu atingiu o limite temporário de requisições.");
  }
  if (!response.ok) throw new Error(`Kitsu HTTP ${response.status}.`);
  return (await response.json()) as T;
}

function hasExpiredSignedKitsuMediaUrl(value: unknown): boolean {
  const inspect = (candidate: unknown): boolean => {
    if (typeof candidate === "string") {
      if (!candidate.includes("X-Amz-Signature")) return false;
      try {
        const url = new URL(candidate);
        const date = url.searchParams.get("X-Amz-Date") ?? "";
        const expires = Number(url.searchParams.get("X-Amz-Expires"));
        const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date);
        if (!match || !Number.isFinite(expires) || expires <= 0) return true;
        const signedAt = Date.UTC(
          Number(match[1]), Number(match[2]) - 1, Number(match[3]),
          Number(match[4]), Number(match[5]), Number(match[6]),
        );
        return Date.now() >= signedAt + expires * 1000 - 30_000;
      } catch {
        return true;
      }
    }
    if (Array.isArray(candidate)) return candidate.some(inspect);
    if (candidate && typeof candidate === "object") {
      return Object.values(candidate as Record<string, unknown>).some(inspect);
    }
    return false;
  };
  return inspect(value);
}

/**
 * Cache público compartilhado no PostgreSQL Admin. Só faz chamadas externas
 * após obter o gate global; em falhas, devolve dados stale quando disponíveis.
 */
export async function fetchKitsuPublicJson<T>(rawPath: string): Promise<T> {
  if (typeof window !== "undefined") throw new Error("Kitsu público é server-only.");
  const path = cacheKey(rawPath);
  const fresh = await readCache<T>(path, true);
  if (fresh !== null && !hasExpiredSignedKitsuMediaUrl(fresh)) return fresh;

  const stale = await readCache<T>(path, false);
  const token = crypto.randomUUID();
  const startedAt = Date.now();
  let acquired = false;

  while (!acquired && Date.now() - startedAt < WAIT_MS) {
    acquired = await acquireGate(token);
    if (!acquired) {
      const appeared = await readCache<T>(path, true);
      if (appeared !== null && !hasExpiredSignedKitsuMediaUrl(appeared)) {
        return appeared;
      }
      await sleep(POLL_MS);
    }
  }
  if (!acquired) {
    if (stale !== null) return stale;
    throw new Error("Fila global do Kitsu ocupada; tente novamente em instantes.");
  }

  try {
    const secondRead = await readCache<T>(path, true);
    if (secondRead !== null && !hasExpiredSignedKitsuMediaUrl(secondRead)) {
      return secondRead;
    }

    try {
      const payload = await fetchKitsuJson<T>(path, token);
      const sql = await getHikariAdminSql();
      await sql.query(
        `INSERT INTO "hikari_kitsu_api_cache" ("cache_key", "payload", "fetched_at", "created_at", "updated_at")
         VALUES ($1, $2::jsonb, NOW(), NOW(), NOW())
         ON CONFLICT ("cache_key") DO UPDATE SET
           "payload" = EXCLUDED."payload", "fetched_at" = NOW(), "updated_at" = NOW()`,
        [path, JSON.stringify(payload)],
      );
      return payload;
    } catch (error) {
      if (stale !== null) return stale;
      throw error;
    }
  } finally {
    await releaseGate(token);
  }
}
