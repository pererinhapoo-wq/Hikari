import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getAdminSqlIfEnabled,
  isAdminDatabaseConfigured,
  isAdminDbEnabled,
  readAdminDatabaseUrl,
} from "./admin-db";

describe("HIKARI ADMIN — módulo isolado src/lib/admin-db.ts", () => {
  it("não faz fallback para DATABASE_URL, CORE 2 ou HIKARI_EPISODE_DATABASE_URL", () => {
    const otherDbsOnly = {
      DATABASE_URL: "postgresql://u:p@legacy.neon.tech/neondb",
      DATABASE_URL_CORE_2: "postgresql://u:p@core2.neon.tech/hikari_core_2",
      HIKARI_EPISODE_DATABASE_URL: "postgresql://u:p@episode.neon.tech/hikari_episode",
      HIKARI_ADMIN_DB_ENABLED: "true",
    };

    assert.equal(readAdminDatabaseUrl(otherDbsOnly), undefined);
    assert.equal(isAdminDatabaseConfigured(otherDbsOnly), false);
    assert.equal(isAdminDbEnabled(otherDbsOnly), false);
  });

  it("mantém HIKARI_ADMIN_DB_ENABLED desligada por padrão mesmo quando HIKARI_ADMIN_DATABASE_URL existe", async () => {
    const configuredDefaultOff = {
      HIKARI_ADMIN_DATABASE_URL: "postgresql://u:p@admin.neon.tech/hikari_admin",
    };
    assert.equal(
      readAdminDatabaseUrl(configuredDefaultOff),
      "postgresql://u:p@admin.neon.tech/hikari_admin",
    );
    assert.equal(isAdminDatabaseConfigured(configuredDefaultOff), true);
    assert.equal(isAdminDbEnabled(configuredDefaultOff), false);
    assert.equal(await getAdminSqlIfEnabled(configuredDefaultOff), null);

    assert.equal(
      isAdminDbEnabled({
        ...configuredDefaultOff,
        HIKARI_ADMIN_DB_ENABLED: "false",
      }),
      false,
    );
    assert.equal(
      isAdminDbEnabled({
        ...configuredDefaultOff,
        HIKARI_ADMIN_DB_ENABLED: "TRUE",
      }),
      true,
    );
  });
});
