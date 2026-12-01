/**
 * Migrations SQL idempotentes e versionadas para espelhamento do Calendário no Supabase ("hikari-calendar")
 * Reproduz fielmente o schema oficial do Neon (0036_catalog_airing_schedule_and_anime_manual_fields.sql
 * e catalog_weekly_recurrence em calendar-schedule.server.ts).
 */
export const SUPABASE_CALENDAR_MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS "catalog_airing_schedule" (
    "id" text PRIMARY KEY,
    "anilistId" integer NOT NULL,
    "animeId" text NOT NULL,
    "episode" integer NOT NULL,
    "airingAt" timestamp with time zone NOT NULL,
    "timeUntilAiring" integer,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "catalog_airing_schedule_anilist_ep_key" UNIQUE ("anilistId", "episode")
  );
  `,
  `
  CREATE INDEX IF NOT EXISTS "idx_catalog_airing_schedule_airing_at" 
  ON "catalog_airing_schedule" ("airingAt");
  `,
  `
  CREATE INDEX IF NOT EXISTS "idx_catalog_airing_schedule_anime_id" 
  ON "catalog_airing_schedule" ("animeId");
  `,
  `
  CREATE TABLE IF NOT EXISTS "catalog_weekly_recurrence" (
    "id" text PRIMARY KEY,
    "animeId" text NOT NULL,
    "dayOfWeek" smallint NOT NULL,
    "timezone" text DEFAULT 'America/Sao_Paulo' NOT NULL,
    "active" boolean DEFAULT true NOT NULL,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "catalog_weekly_recurrence_anime_day_key" UNIQUE ("animeId", "dayOfWeek")
  );
  `,
  `
  CREATE INDEX IF NOT EXISTS "idx_catalog_weekly_recurrence_day_of_week" 
  ON "catalog_weekly_recurrence" ("dayOfWeek") WHERE "active" = true;
  `,
  `
  CREATE TABLE IF NOT EXISTS "calendar_recurrences" (
    "id" text PRIMARY KEY,
    "animeId" text NOT NULL,
    "dayOfWeek" smallint NOT NULL,
    "timezone" text DEFAULT 'America/Sao_Paulo' NOT NULL,
    "active" boolean DEFAULT true NOT NULL,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
  );
  `,
];

const initializedSupabaseClients = new WeakSet<object>();

export async function ensureSupabaseCalendarSchema(sql: import("@/lib/db").Sql): Promise<void> {
  if (typeof sql === "object" || typeof sql === "function") {
    if (initializedSupabaseClients.has(sql)) {
      return;
    }
  }
  for (const query of SUPABASE_CALENDAR_MIGRATIONS) {
    await sql.query(query);
  }
  if (typeof sql === "object" || typeof sql === "function") {
    initializedSupabaseClients.add(sql);
  }
}
