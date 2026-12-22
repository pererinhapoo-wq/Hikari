import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AuthDatabaseConfigurationError,
  resolveAuthDatabaseBackend,
} from "./database-config.server";

describe("Better Auth database separation", () => {
  it("selects CORE 2 even when the application CORE URL is also set", () => {
    assert.deepEqual(
      resolveAuthDatabaseBackend({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://core/app",
        DATABASE_URL_CORE_2: " postgres://core2/auth ",
      }),
      {
        source: "postgres",
        connectionString: "postgres://core2/auth",
      },
    );
  });

  it("fails closed in production without CORE 2 instead of falling back to CORE", () => {
    assert.throws(
      () =>
        resolveAuthDatabaseBackend({
          NODE_ENV: "production",
          DATABASE_URL: "postgres://core/app",
        }),
      (error: unknown) =>
        error instanceof AuthDatabaseConfigurationError &&
        error.message.includes("DATABASE_URL_CORE_2") &&
        error.message.includes("não pode usar DATABASE_URL"),
    );
  });

  it("reuses the PGLite backend in development when no database URL is configured", () => {
    assert.deepEqual(
      resolveAuthDatabaseBackend({
        NODE_ENV: "development",
        DATABASE_URL_CORE_2: " ",
      }),
      { source: "pglite" },
    );
  });

  it("does not silently use the application CORE URL in development", () => {
    assert.throws(
      () =>
        resolveAuthDatabaseBackend({
          NODE_ENV: "development",
          DATABASE_URL: "postgres://core/app",
        }),
      (error: unknown) =>
        error instanceof AuthDatabaseConfigurationError &&
        error.message.includes("Better Auth não pode usar DATABASE_URL"),
    );
  });
});
