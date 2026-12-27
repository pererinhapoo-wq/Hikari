import { neon } from "@neondatabase/serverless";
import { types as pgTypes } from "pg";
import {
  resolveHikariAdminDatabaseUrl,
  type HikariAdminDatabaseEnv,
} from "@/lib/hikari-admin-db.server";

/**
 * Creates a request-scoped, HTTP-only query function for read-only HIKARI ADMIN
 * exports. Unlike pg.Pool, the Neon HTTP driver does not open or retain TCP
 * sockets between Cloudflare Worker invocations.
 */
export function createHikariAdminHttpSql(
  envOverride?: HikariAdminDatabaseEnv,
): <T = Record<string, unknown>>(statement: string) => Promise<T[]> {
  const connectionString = resolveHikariAdminDatabaseUrl(envOverride);
  const client = neon(connectionString, {
    types: {
      getTypeParser(oid, format) {
        if (oid === 20) return Number;
        if (oid === 1082 || oid === 1186) return (value: string) => value;
        return pgTypes.getTypeParser(oid, format);
      },
    },
  });

  return <T = Record<string, unknown>>(statement: string) =>
    client.query<T>(statement, []);
}
