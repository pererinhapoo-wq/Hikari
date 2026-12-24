import type { DbSource, Sql } from "./db";

export type BuiltinDatabaseId =
  | "core"
  | "social"
  | "comments"
  | "profile"
  | "episodes"
  | "operations";
export type DatabaseId = BuiltinDatabaseId | (string & {});

export type BuiltinHikariModuleId =
  | "auth"
  | "profile"
  | "blocks"
  | "notifications"
  | "catalog"
  | "episodes"
  | "progress"
  | "admin"
  | "settings"
  | "social"
  | "comments";

export type HikariModuleId = BuiltinHikariModuleId | (string & {});

export interface DatabaseSpec {
  id: DatabaseId;
  label: string;
  envVar: string;
  allowPgliteFallbackInDev: boolean;
  migrationsDir: string;
  migrationsTable: string;
  advisoryLockId: string;
  requiredTables: readonly string[];
  poolMax?: number;
}

export interface DatabaseIntegrityResult {
  id: DatabaseId;
  label: string;
  envVar: string;
  configured: boolean;
  backend: DbSource | "unconfigured";
  connected: boolean;
  status: "ok" | "degraded" | "error";
  latencyMs: number | null;
  missingTables: string[];
  checkedTables: string[];
  migrationsTablePresent: boolean | null;
  appliedMigrationsCount: number | null;
  error: string | null;
}

export interface AllDatabasesIntegrityReport {
  ok: boolean;
  checkedAt: string;
  databases: Record<string, DatabaseIntegrityResult>;
}

export interface DatabaseTargetConfig {
  id: DatabaseId;
  label: string;
  envVar: string;
  migrationsDir: string;
  migrationsTable: string;
  advisoryLockId: string;
  logPrefix: string;
}

export type TransactionFn<T> = (tx: Sql) => Promise<T>;
