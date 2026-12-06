import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  runCommentsDataMigration,
  CommentsMigrationError,
  resolveNeonEndpointIdentity,
  extractNeonEndpointId,
  validateCommentsMigrationConnections,
  inspectDatabaseIdentity,
  parseTimestampToUtcMicros,
  formatUtcMicrosIso,
  normalizeTimestampUtcIso,
  sanitizeErrorMessage,
  sortCommentsTopologically,
  COMMENTS_DATA_MIGRATION_LOCK_ID,
} from "./migrate-comments-data.mjs";

async function enableCoreWriteFreeze(pgInstance, { tables = ["comment", "comment_like", "comment_report", "comment_typing"] } = {}) {
  await pgInstance.exec(`
    CREATE OR REPLACE FUNCTION hikari_comments_core_write_freeze()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION 'CORE write freeze active on table %', TG_TABLE_NAME USING ERRCODE = '55000';
    END;
    $$;
  `);

  for (const tableName of tables) {
    await pgInstance.exec(`
      DROP TRIGGER IF EXISTS "hikari_core_freeze_${tableName}" ON "${tableName}";
      CREATE TRIGGER "hikari_core_freeze_${tableName}"
      BEFORE INSERT OR UPDATE OR DELETE ON "${tableName}"
      FOR EACH STATEMENT
      EXECUTE FUNCTION hikari_comments_core_write_freeze();
    `);
  }
}

async function enableCommentsMaintenanceGuard(pgInstance, { tables = ["comment", "comment_like", "comment_report", "comment_typing"] } = {}) {
  await pgInstance.exec(`
    CREATE OR REPLACE FUNCTION hikari_comments_dest_guard()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF COALESCE(current_setting('hikari.comments_migration_lock', true), '') <> '884192038473' THEN
        RAISE EXCEPTION 'COMMENTS maintenance guard active on table %', TG_TABLE_NAME USING ERRCODE = '55000';
      END IF;
      RETURN NULL;
    END;
    $$;
  `);

  for (const tableName of tables) {
    await pgInstance.exec(`
      DROP TRIGGER IF EXISTS "hikari_dest_guard_${tableName}" ON "${tableName}";
      CREATE TRIGGER "hikari_dest_guard_${tableName}"
      BEFORE INSERT OR UPDATE OR DELETE ON "${tableName}"
      FOR EACH STATEMENT
      EXECUTE FUNCTION hikari_comments_dest_guard();
    `);
  }
}

function createMockPoolFactory(pgCore, pgComments) {
  return (url, role) => {
    const pg = role === "core" ? pgCore : pgComments;
    return {
      connect: async () => ({
        query: async (text, params = []) => {
          if (typeof text === "string" && text.includes("current_database()")) {
            return { rows: [{ db_name: role === "core" ? "core_db" : "comments_db" }] };
          }
          if (params && params.length > 0) {
            return pg.query(text, params);
          }
          if (typeof text === "string" && text.trim().toUpperCase() === "SELECT 1;") {
            return { rows: [{ "?column?": 1 }] };
          }
          return pg.query(text);
        },
        release: () => {},
      }),
      end: async () => {},
    };
  };
}

function createMockFetch(scenario = "distinct_projects") {
  let projectPageCalls = 0;

  return async (rawUrl) => {
    const urlObj = new URL(rawUrl);
    const pathname = urlObj.pathname;

    if (pathname === "/api/v2/projects") {
      projectPageCalls += 1;

      if (scenario === "unauthorized") {
        return { ok: false, status: 401 };
      }
      if (scenario === "api_error") {
        return { ok: false, status: 503 };
      }
      if (scenario === "malformed") {
        return { ok: true, status: 200, json: async () => ({ projects: "invalid" }) };
      }
      if (scenario === "repeated_cursor") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: "proj-core-111" }],
            pagination: { cursor: "repeat_cursor" },
          }),
        };
      }
      if (scenario === "infinite_pages") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: `proj-${projectPageCalls}` }],
            pagination: { cursor: `cursor_page_${projectPageCalls}` },
          }),
        };
      }

      return {
        ok: true,
        status: 200,
        json: async () => ({
          projects: [{ id: "proj-core-111" }, { id: "proj-comments-222" }, { id: "proj-shared-333" }],
          pagination: null,
        }),
      };
    }

    if (pathname.includes("/endpoints")) {
      if (scenario === "endpoint_http_error") {
        return { ok: false, status: 500 };
      }
      if (scenario === "endpoint_network_error") {
        throw new Error("ECONNRESET: Neon endpoints connection reset");
      }
      if (scenario === "endpoint_invalid_json") {
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new Error("Unexpected token < in JSON at position 0");
          },
        };
      }

      if (pathname.includes("/proj-core-111/endpoints")) {
        if (scenario === "missing_branch_id") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              endpoints: [{ id: "ep-core-abc", project_id: "proj-core-111", branch_id: "" }],
            }),
          };
        }
        if (scenario === "wrong_project_id") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              endpoints: [{ id: "ep-core-abc", project_id: "proj-wrong-999", branch_id: "branch-1" }],
            }),
          };
        }
        if (scenario === "duplicate_endpoint") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              endpoints: [
                { id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-1" },
                { id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-duplicate" },
              ],
            }),
          };
        }

        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-1" }],
          }),
        };
      }

      if (pathname.includes("/proj-comments-222/endpoints")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-comments-xyz", project_id: "proj-comments-222", branch_id: "branch-2" }],
          }),
        };
      }

      if (pathname.includes("/proj-shared-333/endpoints")) {
        if (scenario === "same_project_diff_endpoints") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              endpoints: [
                { id: "ep-shared-one", project_id: "proj-shared-333", branch_id: "branch-a" },
                { id: "ep-shared-two", project_id: "proj-shared-333", branch_id: "branch-b" },
              ],
            }),
          };
        }
      }

      return { ok: true, status: 200, json: async () => ({ endpoints: [] }) };
    }

    return { ok: false, status: 404 };
  };
}

describe("Neon API v2 Verified Comments Data Migration", () => {
  // Teste 1: Falha HTTP ao consultar endpoints: aborto
  it("1. Falha HTTP ao consultar endpoints: aborto", async () => {
    const fetchImpl = createMockFetch("endpoint_http_error");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Erro HTTP 500")
    );
  });

  // Teste 2: Falha de rede ou timeout: aborto
  it("2. Falha de rede ou timeout: aborto", async () => {
    const fetchImpl = createMockFetch("endpoint_network_error");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Falha de rede")
    );
  });

  // Teste 3: JSON inválido de endpoint: aborto
  it("3. JSON inválido de endpoint: aborto", async () => {
    const fetchImpl = createMockFetch("endpoint_invalid_json");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Resposta JSON inválida")
    );
  });

  // Teste 4: Cursor repetido: aborto
  it("4. Cursor repetido: aborto", async () => {
    const fetchImpl = createMockFetch("repeated_cursor");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Cursor repetido detectado")
    );
  });

  // Teste 5: Limite máximo de páginas: aborto
  it("5. Limite máximo de páginas: aborto", async () => {
    const fetchImpl = createMockFetch("infinite_pages");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { maxPages: 2, orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Limite máximo de páginas")
    );
  });

  // Teste 6: 'branch_id' ausente: aborto
  it("6. 'branch_id' ausente: aborto", async () => {
    const fetchImpl = createMockFetch("missing_branch_id");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Campos obrigatórios")
    );
  });

  // Teste 7: Endpoint associado ao projeto errado: aborto
  it("7. Endpoint associado ao projeto errado: aborto", async () => {
    const fetchImpl = createMockFetch("wrong_project_id");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("associado ao projeto errado")
    );
  });

  // Teste 8: Endpoint duplicado ou ambíguo: aborto
  it("8. Endpoint duplicado ou ambíguo: aborto", async () => {
    const fetchImpl = createMockFetch("duplicate_endpoint");
    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId: "org-test-123" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("duplicado ou ambíguo")
    );
  });

  // Teste 9: Falha na criação do segundo pool: primeiro pool encerrado
  it("9. Falha na criação do segundo pool: primeiro pool encerrado", async () => {
    let corePoolEnded = false;
    const poolFactory = (url, role) => {
      if (role === "core") {
        return {
          connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
          end: async () => {
            corePoolEnded = true;
          },
        };
      }
      throw new Error("Falha intencional ao criar pool de COMMENTS");
    };

    const fetchImpl = createMockFetch("distinct_projects");
    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_test_key",
        orgId: "org-test-123",
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      }),
      /Falha intencional ao criar pool de COMMENTS/
    );

    assert.equal(corePoolEnded, true);
  });

  // Teste 10: Falha no 'release()': pools encerrados
  it("10. Falha no 'release()': pools encerrados", async () => {
    let corePoolEnded = false;
    let commentsPoolEnded = false;

    const poolFactory = (url, role) => ({
      connect: async () => ({
        query: async (text) => {
          if (text.includes("current_database()")) return { rows: [{ db_name: role + "_db" }] };
          return { rows: [{ "?column?": 1 }] };
        },
        release: () => {
          if (role === "core") {
            throw new Error("Falha intencional no release do cliente CORE");
          }
        },
      }),
      end: async () => {
        if (role === "core") corePoolEnded = true;
        if (role === "comments") commentsPoolEnded = true;
      },
    });

    const fetchImpl = createMockFetch("distinct_projects");
    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_test_key",
        orgId: "org-test-123",
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      }),
      /Falha intencional no release do cliente CORE/
    );

    assert.equal(corePoolEnded, true);
    assert.equal(commentsPoolEnded, true);
  });

  // Teste 11: Identidade Neon validada antes de abrir transações
  it("11. Identidade Neon validada antes de abrir transações", async () => {
    const sequence = [];
    const fetchImpl = async (_rawUrl) => {
      sequence.push("neon_api_call");
      return { ok: false, status: 401 };
    };

    const poolFactory = (_url, _role) => ({
      connect: async () => ({
        query: async (text) => {
          sequence.push(`pg_query:${text}`);
          return { rows: [] };
        },
        release: () => {},
      }),
      end: async () => {},
    });

    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_invalid_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_invalid_key",
        orgId: "org-test-123",
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      }),
      CommentsMigrationError
    );

    assert.equal(sequence.includes("neon_api_call"), true);
    assert.equal(sequence.some((s) => s.startsWith("pg_query")), false);
  });

  // Teste 12: Dry-run sem qualquer escrita
  it("12. Dry-run sem qualquer escrita", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();

    try {
      await corePg.exec(`
        CREATE TABLE "comment" (
          "id" text PRIMARY KEY,
          "userId" text NOT NULL,
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "content" text NOT NULL,
          "parentId" text,
          "isSpoiler" boolean NOT NULL DEFAULT false,
          "imageUrl" text,
          "createdAt" timestamptz DEFAULT now() NOT NULL,
          "updatedAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_like" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "type" text NOT NULL DEFAULT 'like',
          "createdAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_report" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "reason" text NOT NULL,
          "status" text NOT NULL DEFAULT 'pending',
          "resolvedAt" timestamptz,
          "resolvedBy" text,
          "createdAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_typing" (
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "userId" text NOT NULL,
          "expiresAt" timestamptz NOT NULL,
          "updatedAt" timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY ("animeId", "episodeId", "userId")
        );
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c1', 'u1', 'a1', 'e1', 'hello dry run');
      `);

      await commentsPg.exec(`
        CREATE TABLE "comment" (
          "id" text PRIMARY KEY,
          "content" text
        );
      `);

      const poolFactory = createMockPoolFactory(corePg, commentsPg);
      const fetchImpl = createMockFetch("distinct_projects");

      const result = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc.us-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.us-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_test_key",
        orgId: "org-test-123",
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      });

      assert.equal(result.success, true);
      assert.equal(result.dryRun, true);
      assert.equal(result.stats.core.comments, 1);

      const destRows = await commentsPg.query(`SELECT count(*)::int as count FROM "comment";`);
      assert.equal(destRows.rows[0].count, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 13: Estatísticas contabilizando apenas inserções efetivas
  it("13. Estatísticas contabilizando apenas inserções efetivas", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();

    try {
      await corePg.exec(`
        CREATE TABLE "comment" (
          "id" text PRIMARY KEY,
          "userId" text NOT NULL,
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "content" text NOT NULL,
          "parentId" text,
          "isSpoiler" boolean NOT NULL DEFAULT false,
          "imageUrl" text,
          "createdAt" timestamptz DEFAULT now() NOT NULL,
          "updatedAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_like" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "type" text NOT NULL DEFAULT 'like',
          "createdAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_report" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "reason" text NOT NULL,
          "status" text NOT NULL DEFAULT 'pending',
          "resolvedAt" timestamptz,
          "resolvedBy" text,
          "createdAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_typing" (
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "userId" text NOT NULL,
          "expiresAt" timestamptz NOT NULL,
          "updatedAt" timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY ("animeId", "episodeId", "userId")
        );
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'existing comment', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('c2', 'u2', 'a1', 'e1', 'new comment', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      `);

      await commentsPg.exec(`
        CREATE TABLE "comment" (
          "id" text PRIMARY KEY,
          "userId" text NOT NULL,
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "content" text NOT NULL,
          "parentId" text,
          "isSpoiler" boolean NOT NULL DEFAULT false,
          "imageUrl" text,
          "createdAt" timestamptz DEFAULT now() NOT NULL,
          "updatedAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_like" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "type" text NOT NULL DEFAULT 'like',
          "createdAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_report" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "reason" text NOT NULL,
          "status" text NOT NULL DEFAULT 'pending',
          "resolvedAt" timestamptz,
          "resolvedBy" text,
          "createdAt" timestamptz DEFAULT now() NOT NULL
        );
        CREATE TABLE "comment_typing" (
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "userId" text NOT NULL,
          "expiresAt" timestamptz NOT NULL,
          "updatedAt" timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY ("animeId", "episodeId", "userId")
        );
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'existing comment', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      `);

      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const poolFactory = createMockPoolFactory(corePg, commentsPg);
      const fetchImpl = createMockFetch("distinct_projects");

      const result = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc.us-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.us-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_test_key",
        orgId: "org-test-123",
        dryRun: false,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      });

      assert.equal(result.success, true);
      assert.equal(result.dryRun, false);
      assert.equal(result.stats.core.comments, 2);
      assert.equal(result.stats.transferred.comments, 1);

      const destCount = await commentsPg.query(`SELECT count(*)::int as count FROM "comment";`);
      assert.equal(destCount.rows[0].count, 2);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste Adicional: Mesmo projeto causa aborto
  it("14. Mesmo projeto com endpoints diferentes causa aborto", async () => {
    const fetchImpl = createMockFetch("same_project_diff_endpoints");
    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-shared-one.us-east-1.aws.neon.tech/db1",
        commentsUrl: "postgres://u:p@ep-shared-two.us-east-1.aws.neon.tech/db2",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_test_key",
        orgId: "org-test-123",
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        fetchImpl,
      }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE ISOLAMENTO EFETIVO")
    );
  });

  // Teste 15: Extração e validação de hostname Neon com -pooler (PgBouncer), direct e inválidos
  it("15. Endpoint Neon com -pooler (PgBouncer), direct e hostnames inválidos", async () => {
    assert.equal(extractNeonEndpointId("ep-abc123-pooler.sa-east-1.aws.neon.tech"), "ep-abc123");
    assert.equal(extractNeonEndpointId("ep-abc123.sa-east-1.aws.neon.tech"), "ep-abc123");
    assert.equal(
      extractNeonEndpointId("ep-pooler-core-123-pooler.us-east-1.aws.neon.tech"),
      "ep-pooler-core-123"
    );
    assert.equal(extractNeonEndpointId("ep-pooler-core-123.us-east-1.aws.neon.tech"), "ep-pooler-core-123");

    // Hostnames inválidos devem retornar null e ser bloqueados na validação de conexões
    for (const invalidHost of [
      "localhost",
      "db.example.com",
      "ep-abc123.evil.com",
      "not-ep.sa-east-1.aws.neon.tech",
      "ep-.sa-east-1.aws.neon.tech",
      "ep-pooler.sa-east-1.aws.neon.tech",
      "ep-abc123.sa-east-1.aws.neon.tech.",
    ]) {
      assert.equal(extractNeonEndpointId(invalidHost), null);
      assert.throws(
        () =>
          validateCommentsMigrationConnections({
            coreUrl: `postgres://u:p@${invalidHost}/core_db`,
            commentsUrl: "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
          }),
        CommentsMigrationError
      );
    }

    // Mesma instância acessada via direct + pooler no mesmo banco deve ser bloqueada imediatamente
    assert.throws(
      () =>
        validateCommentsMigrationConnections({
          coreUrl: "postgres://u:p@ep-abc123.sa-east-1.aws.neon.tech/neondb",
          commentsUrl: "postgres://u:p@ep-abc123-pooler.sa-east-1.aws.neon.tech/neondb",
        }),
      /mesmo Endpoint ID do Neon/
    );

    // Conexão pooled no CORE + direct no COMMENTS em projetos distintos deve ser aprovada
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
      `);
      const poolFactory = createMockPoolFactory(corePg, commentsPg);
      const fetchImpl = createMockFetch("distinct_projects");

      const result = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc-pooler.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: "org-test-123",
        neonApiKey: "neon_test_key",
        orgId: "org-test-123",
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      });

      assert.equal(result.success, true);
      assert.equal(result.dryRun, true);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 16: Timeout integral durante fetch() e durante response.json() em projetos e endpoints
  it("16. Timeout ativo durante fetch() e response.json() na listagem de projetos e endpoints", async () => {
    // 16a. Timeout durante fetch() na listagem de projetos
    const hangProjectsFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", hangProjectsFetch, {
        timeoutMs: 25,
        orgId: "org-test-123",
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("Timeout") &&
        err.message.includes("listagem de projetos")
    );

    // 16b. Timeout durante response.json() na listagem de projetos (sinal permanece ativo até consumir resposta)
    let projectsSignalRef = null;
    const hangProjectsJsonFetch = async (_url, { signal }) => {
      projectsSignalRef = signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", hangProjectsJsonFetch, {
        timeoutMs: 25,
        orgId: "org-test-123",
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("Timeout ao ler resposta JSON") &&
        err.message.includes("listagem de projetos")
    );
    assert.equal(projectsSignalRef?.aborted, true);

    // 16c. Timeout durante fetch() na consulta de endpoints
    const hangEndpointsFetch = async (rawUrl, { signal }) => {
      const { pathname } = new URL(rawUrl);
      if (pathname === "/api/v2/projects") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ projects: [{ id: "proj-core-111" }], pagination: null }),
        };
      }
      assert.equal(signal.aborted, false);
      return new Promise(() => {});
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", hangEndpointsFetch, {
        timeoutMs: 25,
        orgId: "org-test-123",
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("Timeout") &&
        err.message.includes("proj-core-111")
    );

    // 16d. Timeout durante response.json() na consulta de endpoints
    let endpointsSignalRef = null;
    const hangEndpointsJsonFetch = async (rawUrl, { signal }) => {
      const { pathname } = new URL(rawUrl);
      if (pathname === "/api/v2/projects") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ projects: [{ id: "proj-core-111" }], pagination: null }),
        };
      }
      endpointsSignalRef = signal;
      assert.equal(signal.aborted, false);
      return {
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", hangEndpointsJsonFetch, {
        timeoutMs: 25,
        orgId: "org-test-123",
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("Timeout ao ler resposta JSON") &&
        err.message.includes("proj-core-111")
    );
    assert.equal(endpointsSignalRef?.aborted, true);
  });

  // Teste 17: Sanitização de erros sem expor err.message bruto, NEON_API_KEY, URLs ou credenciais
  it("17. Sanitização de erros preserva etapa e status HTTP sem vazar segredos ou mensagens brutas", async () => {
    const secretKey = "napi_super_secret_neon_key_12345";
    const leakyRawMessage = `request to https://console.neon.tech/api/v2/projects?token=secret999 failed with Bearer ${secretKey} and postgres://admin:s3cr3tPass@ep-core-abc.sa-east-1.aws.neon.tech/core_db`;

    const leakyFetch = async () => {
      throw new Error(leakyRawMessage);
    };

    const loggedErrors = [];
    const logger = {
      log: () => {},
      error: (...args) => loggedErrors.push(args.join(" ")),
    };

    const coreSecretKey = "napi_super_secret_core_key_98765";
    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://admin:s3cr3tPass@ep-core-abc-pooler.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://admin:otherPass@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreSecretKey,
        coreNeonOrgId: "org-core-secret-888",
        neonApiKey: secretKey,
        orgId: "org-secret-999",
        dryRun: true,
        logger,
        fetchImpl: leakyFetch,
      }),
      (err) => {
        assert.equal(err instanceof CommentsMigrationError, true);
        assert.equal(err.message.includes("listagem de projetos"), true);
        assert.equal(err.message.includes("Falha de rede"), true);
        assert.equal(err.message.includes(coreSecretKey), false);
        assert.equal(err.message.includes(secretKey), false);
        assert.equal(err.message.includes("org-core-secret-888"), false);
        assert.equal(err.message.includes("org-secret-999"), false);
        assert.equal(err.message.includes("s3cr3tPass"), false);
        assert.equal(err.message.includes("https://"), false);
        assert.equal(err.message.includes("postgres://"), false);
        return true;
      }
    );

    const joinedLogs = loggedErrors.join("\n");
    assert.equal(joinedLogs.includes(coreSecretKey), false);
    assert.equal(joinedLogs.includes(secretKey), false);
    assert.equal(joinedLogs.includes("org-core-secret-888"), false);
    assert.equal(joinedLogs.includes("org-secret-999"), false);
    assert.equal(joinedLogs.includes("s3cr3tPass"), false);
    assert.equal(joinedLogs.includes("otherPass"), false);
    assert.equal(joinedLogs.includes("https://"), false);
    assert.equal(joinedLogs.includes("postgres://"), false);

    // Verifica preservação do status HTTP e etapa quando ocorre erro HTTP
    const httpErrorFetch = async (rawUrl) => {
      const { pathname } = new URL(rawUrl);
      if (pathname === "/api/v2/projects") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ projects: [{ id: "proj-core-111" }], pagination: null }),
        };
      }
      return { ok: false, status: 502 };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", secretKey, httpErrorFetch, { orgId: "org-secret-999" }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("HTTP 502") &&
        err.message.includes("consulta de endpoints do projeto 'proj-core-111'") &&
        !err.message.includes(secretKey) &&
        !err.message.includes("org-secret-999")
    );

    // Verifica sanitizeErrorMessage diretamente
    const sanitized = sanitizeErrorMessage(leakyRawMessage, [secretKey]);
    assert.equal(sanitized.includes(secretKey), false);
    assert.equal(sanitized.includes("s3cr3tPass"), false);
    assert.equal(sanitized.includes("secret999"), false);
    assert.equal(sanitized.includes("console.neon.tech"), false);
    assert.equal(sanitized.includes("ep-core-abc"), false);
  });

  // Teste 18: Envio obrigatório de org_id na listagem de projetos (incluindo paginação e leitura via process.env)
  it("18. Envia org_id em GET /api/v2/projects para CORE, COMMENTS e páginas seguintes", async () => {
    const requestedUrls = [];
    const orgId = "org-neon-abc-987";

    const paginatedFetch = async (rawUrl) => {
      requestedUrls.push(rawUrl);
      const urlObj = new URL(rawUrl);
      const { pathname, searchParams } = urlObj;

      if (pathname === "/api/v2/projects") {
        assert.equal(searchParams.get("org_id"), orgId);
        if (!searchParams.get("cursor")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              projects: [{ id: "proj-core-111" }],
              pagination: { cursor: "page-2-cursor" },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: "proj-comments-222" }],
            pagination: null,
          }),
        };
      }

      if (pathname === "/api/v2/projects/proj-core-111/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-1" }],
          }),
        };
      }

      if (pathname === "/api/v2/projects/proj-comments-222/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-comments-xyz", project_id: "proj-comments-222", branch_id: "branch-2" }],
          }),
        };
      }

      return { ok: false, status: 404 };
    };

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const prevEnvCoreKey = process.env.NEON_API_KEY_CORE;
    const prevEnvCoreOrgId = process.env.NEON_ORG_ID_CORE;
    const prevEnvOrgId = process.env.NEON_ORG_ID;
    process.env.NEON_API_KEY_CORE = "neon_core_test_key";
    process.env.NEON_ORG_ID_CORE = orgId;
    process.env.NEON_ORG_ID = orgId;

    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
      `);
      const poolFactory = createMockPoolFactory(corePg, commentsPg);
      const logs = [];
      const logger = {
        log: (...args) => logs.push(args.join(" ")),
        error: (...args) => logs.push(args.join(" ")),
      };

      const res = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
        neonApiKey: "neon_test_key",
        dryRun: true,
        logger,
        poolFactory,
        fetchImpl: paginatedFetch,
      });

      assert.equal(res.success, true);

      const projectRequests = requestedUrls
        .map((u) => new URL(u))
        .filter((u) => u.pathname === "/api/v2/projects");

      // Deve consultar todas as páginas para CORE e COMMENTS, todas contendo org_id
      assert.equal(projectRequests.length, 4);
      for (const reqUrl of projectRequests) {
        assert.equal(reqUrl.searchParams.get("org_id"), orgId);
      }

      // Garante que org_id não foi exposto nos logs
      assert.equal(logs.join("\n").includes(orgId), false);
    } finally {
      if (prevEnvCoreKey === undefined) {
        delete process.env.NEON_API_KEY_CORE;
      } else {
        process.env.NEON_API_KEY_CORE = prevEnvCoreKey;
      }
      if (prevEnvCoreOrgId === undefined) {
        delete process.env.NEON_ORG_ID_CORE;
      } else {
        process.env.NEON_ORG_ID_CORE = prevEnvCoreOrgId;
      }
      if (prevEnvOrgId === undefined) {
        delete process.env.NEON_ORG_ID;
      } else {
        process.env.NEON_ORG_ID = prevEnvOrgId;
      }
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 19: Ausência ou reutilização indevida de NEON_ORG_ID bloqueia antes de qualquer HTTP ou conexão DB
  it("19. Ausência ou reutilização indevida de NEON_ORG_ID bloqueia antes de HTTP ou pool", async () => {
    let fetchCalls = 0;
    let poolCalls = 0;

    const spyFetch = async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const spyPoolFactory = () => {
      poolCalls += 1;
      throw new Error("Não deveria criar pool");
    };

    const prevEnvCoreKey = process.env.NEON_API_KEY_CORE;
    const prevEnvCoreOrgId = process.env.NEON_ORG_ID_CORE;
    const prevEnvOrgId = process.env.NEON_ORG_ID;
    delete process.env.NEON_API_KEY_CORE;
    delete process.env.NEON_ORG_ID_CORE;
    delete process.env.NEON_ORG_ID;

    try {
      for (const badOrgId of [undefined, "", "   "]) {
        await assert.rejects(
          runCommentsDataMigration({
            coreUrl: "postgres://u:p@ep-core-abc.sa-east-1.aws.neon.tech/core_db",
            commentsUrl: "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
            coreNeonApiKey: "neon_core_test_key",
            coreNeonOrgId: "org-core-valid-123",
            neonApiKey: "neon_test_key",
            orgId: badOrgId,
            dryRun: true,
            logger: { log: () => {}, error: () => {} },
            poolFactory: spyPoolFactory,
            fetchImpl: spyFetch,
          }),
          (err) => err instanceof CommentsMigrationError && err.message.includes("NEON_ORG_ID")
        );
      }

      // Não reutilizar DATABASE_URL, DATABASE_URL_COMMENTS ou NEON_API_KEY como org_id
      for (const reusedSecret of [
        "neon_test_key",
        "neon_core_test_key",
        "postgres://u:p@ep-core-abc.sa-east-1.aws.neon.tech/core_db",
        "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
      ]) {
        await assert.rejects(
          runCommentsDataMigration({
            coreUrl: "postgres://u:p@ep-core-abc.sa-east-1.aws.neon.tech/core_db",
            commentsUrl: "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
            coreNeonApiKey: "neon_core_test_key",
            coreNeonOrgId: "org-core-valid-123",
            neonApiKey: "neon_test_key",
            orgId: reusedSecret,
            dryRun: true,
            logger: { log: () => {}, error: () => {} },
            poolFactory: spyPoolFactory,
            fetchImpl: spyFetch,
          }),
          (err) => err instanceof CommentsMigrationError && err.message.includes("NEON_ORG_ID")
        );
      }

      assert.equal(fetchCalls, 0);
      assert.equal(poolCalls, 0);
    } finally {
      if (prevEnvCoreKey !== undefined) {
        process.env.NEON_API_KEY_CORE = prevEnvCoreKey;
      }
      if (prevEnvCoreOrgId !== undefined) {
        process.env.NEON_ORG_ID_CORE = prevEnvCoreOrgId;
      }
      if (prevEnvOrgId !== undefined) {
        process.env.NEON_ORG_ID = prevEnvOrgId;
      }
    }
  });

  // Teste 20: org_id nunca é exposto em logs nem em mensagens sanitizadas de erro
  it("20. org_id não é exposto em logs ou mensagens de erro sanitizadas", async () => {
    const secretOrgId = "org-confidential-998877";
    const leakyErr = new Error(
      `GET https://console.neon.tech/api/v2/projects?org_id=${secretOrgId}&limit=100 failed`
    );

    const sanitized = sanitizeErrorMessage(leakyErr, [secretOrgId]);
    assert.equal(sanitized.includes(secretOrgId), false);
    assert.equal(sanitized.includes("https://console.neon.tech"), false);

    const sanitizedQueryOnly = sanitizeErrorMessage(`param org_id=${secretOrgId} rejected`);
    assert.equal(sanitizedQueryOnly.includes(secretOrgId), false);
  });

  // Teste 21: Página com projetos e cursor válido, seguida de página vazia (mesmo repetindo cursor): encerra normalmente
  it("21. Página com projetos e cursor seguido de página vazia com cursor repetido encerra normalmente", async () => {
    const requestedProjectUrls = [];
    const orgId = "org-neon-live-001";
    let projectPageCalls = 0;

    const fetchImpl = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        requestedProjectUrls.push(urlObj);
        assert.equal(urlObj.searchParams.get("org_id"), orgId);
        projectPageCalls += 1;

        if (projectPageCalls === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              projects: [{ id: "proj-core-111" }],
              pagination: { cursor: "2026-01-01T00:00:00Z" },
            }),
          };
        }

        // Segunda página vazia mantendo o mesmo cursor (comportamento real da API Neon)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [],
            pagination: { cursor: "2026-01-01T00:00:00Z" },
          }),
        };
      }

      if (urlObj.pathname === "/api/v2/projects/proj-core-111/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-1" }],
          }),
        };
      }

      return { ok: false, status: 404 };
    };

    const identity = await resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, {
      orgId,
    });

    assert.deepEqual(identity, {
      endpointId: "ep-core-abc",
      projectId: "proj-core-111",
      branchId: "branch-1",
    });
    assert.equal(requestedProjectUrls.length, 2);
    assert.equal(requestedProjectUrls[0].searchParams.get("cursor"), null);
    assert.equal(requestedProjectUrls[1].searchParams.get("cursor"), "2026-01-01T00:00:00Z");
    for (const u of requestedProjectUrls) {
      assert.equal(u.searchParams.get("org_id"), orgId);
    }
  });

  // Teste 22: Página vazia com cursor encerra imediatamente sem nova requisição
  it("22. Página vazia com cursor encerra sem tentar buscar próxima página", async () => {
    const requestedProjectUrls = [];
    const orgId = "org-neon-live-002";

    const fetchImpl = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        requestedProjectUrls.push(urlObj);
        assert.equal(urlObj.searchParams.get("org_id"), orgId);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [],
            pagination: { cursor: "stale-cursor-abc" },
          }),
        };
      }
      return { ok: false, status: 404 };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("não foi encontrado")
    );
    assert.equal(requestedProjectUrls.length, 1);
    assert.equal(requestedProjectUrls[0].searchParams.get("org_id"), orgId);
  });

  // Teste 23: Cursor repetido em página não vazia provoca aborto
  it("23. Cursor repetido em página não vazia aborta com erro explícito", async () => {
    let calls = 0;
    const orgId = "org-neon-live-003";

    const fetchImpl = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        assert.equal(urlObj.searchParams.get("org_id"), orgId);
        calls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: `proj-${calls}` }],
            pagination: { cursor: "loop-cursor-xyz" },
          }),
        };
      }
      return { ok: false, status: 404 };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Cursor repetido detectado")
    );
    assert.equal(calls, 2);
  });

  // Teste 24: Cursor ausente ou vazio encerra normalmente sem nova requisição
  it("24. Cursor ausente ou vazio encerra paginação normalmente", async () => {
    const orgId = "org-neon-live-004";

    for (const paginationValue of [undefined, null, {}, { cursor: null }, { cursor: "" }, { cursor: "   " }]) {
      let projectCalls = 0;
      const fetchImpl = async (rawUrl) => {
        const urlObj = new URL(rawUrl);
        if (urlObj.pathname === "/api/v2/projects") {
          assert.equal(urlObj.searchParams.get("org_id"), orgId);
          projectCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              projects: [{ id: "proj-core-111" }],
              pagination: paginationValue,
            }),
          };
        }
        if (urlObj.pathname === "/api/v2/projects/proj-core-111/endpoints") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              endpoints: [{ id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-1" }],
            }),
          };
        }
        return { ok: false, status: 404 };
      };

      const identity = await resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId });
      assert.equal(identity.projectId, "proj-core-111");
      assert.equal(projectCalls, 1);
    }
  });

  // Teste 25: Limite de 50 páginas aborta com erro controlado se ainda houver próxima página
  it("25. Limite padrão de 50 páginas aborta quando ainda há próxima página e aprova exatamente na 50ª sem próxima", async () => {
    const orgId = "org-neon-live-005";

    // 25a. 50 páginas não vazias cada uma com novo cursor -> tentativa de 51ª página aborta
    const requestedUrlsOverLimit = [];
    let callsOverLimit = 0;
    const overLimitFetch = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        requestedUrlsOverLimit.push(urlObj);
        assert.equal(urlObj.searchParams.get("org_id"), orgId);
        callsOverLimit += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: `proj-p-${callsOverLimit}` }],
            pagination: { cursor: `cursor-next-${callsOverLimit}` },
          }),
        };
      }
      return { ok: false, status: 404 };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", overLimitFetch, { orgId }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Limite máximo de páginas (50)")
    );
    assert.equal(callsOverLimit, 50);
    assert.equal(requestedUrlsOverLimit.length, 50);

    // 25b. Exatamente 50 páginas encerrando na 50ª (página 50 vazia) -> conclui normalmente
    let callsExactLimit = 0;
    const exactLimitFetch = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        assert.equal(urlObj.searchParams.get("org_id"), orgId);
        callsExactLimit += 1;
        if (callsExactLimit === 50) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              projects: [],
              pagination: { cursor: "cursor-next-49" },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: `proj-p-${callsExactLimit}` }],
            pagination: { cursor: `cursor-next-${callsExactLimit}` },
          }),
        };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-p-49/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-abc", project_id: "proj-p-49", branch_id: "branch-49" }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ endpoints: [] }),
      };
    };

    const identity = await resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", exactLimitFetch, { orgId });
    assert.equal(identity.projectId, "proj-p-49");
    assert.equal(callsExactLimit, 50);
  });

  // Teste 26: org_id continua presente em todas as requisições efetivamente realizadas na auditoria dry-run paginada
  it("26. org_id permanece presente em todas as requisições de listagem para CORE e COMMENTS quando termina por página vazia", async () => {
    const requestedProjectUrls = [];
    const orgId = "org-neon-live-006";

    const fetchImpl = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        requestedProjectUrls.push(urlObj);
        const cursor = urlObj.searchParams.get("cursor");
        if (!cursor) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              projects: [{ id: "proj-core-111" }, { id: "proj-comments-222" }],
              pagination: { cursor: "same-end-cursor" },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [],
            pagination: { cursor: "same-end-cursor" },
          }),
        };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-core-111/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-abc", project_id: "proj-core-111", branch_id: "branch-1" }],
          }),
        };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-comments-222/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-comments-xyz", project_id: "proj-comments-222", branch_id: "branch-2" }],
          }),
        };
      }
      return { ok: false, status: 404 };
    };

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
      `);
      const poolFactory = createMockPoolFactory(corePg, commentsPg);
      const res = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-abc-pooler.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: "neon_core_test_key",
        coreNeonOrgId: orgId,
        neonApiKey: "neon_test_key",
        orgId,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory,
        fetchImpl,
      });

      assert.equal(res.success, true);
      assert.equal(res.dryRun, true);
      assert.equal(requestedProjectUrls.length, 4);
      for (const u of requestedProjectUrls) {
        assert.equal(u.searchParams.get("org_id"), orgId);
      }
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 27: Página vazia com pagination inválido é rejeitada
  it("27. Página vazia com pagination inválido é rejeitada", async () => {
    const orgId = "org-neon-live-007";

    for (const invalidPagination of [[], "invalid", 123, true]) {
      let projectCalls = 0;
      const fetchImpl = async (rawUrl) => {
        const urlObj = new URL(rawUrl);
        if (urlObj.pathname === "/api/v2/projects") {
          assert.equal(urlObj.searchParams.get("org_id"), orgId);
          projectCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              projects: [],
              pagination: invalidPagination,
            }),
          };
        }
        return { ok: false, status: 404 };
      };

      await assert.rejects(
        resolveNeonEndpointIdentity("ep-core-abc", "neon_test_key", fetchImpl, { orgId }),
        (err) =>
          err instanceof CommentsMigrationError &&
          err.message.includes("Estrutura de paginação inválida")
      );
      assert.equal(projectCalls, 1);
    }
  });

  // Teste 28: CORE usa exclusivamente NEON_API_KEY_CORE e NEON_ORG_ID_CORE (via env e parâmetros)
  it("28. CORE usa exclusivamente sua API Key e Organization ID sem vazar segredos", async () => {
    const coreKey = "napi_core_exclusive_key_111";
    const coreOrg = "org-core-exclusive-111";
    const commentsKey = "napi_comments_exclusive_key_222";
    const commentsOrg = "org-comments-exclusive-222";
    const recordedCalls = [];

    const fetchImpl = async (rawUrl, init) => {
      const urlObj = new URL(rawUrl);
      const auth = init?.headers?.Authorization;
      recordedCalls.push({ pathname: urlObj.pathname, orgId: urlObj.searchParams.get("org_id"), auth });

      if (urlObj.pathname === "/api/v2/projects") {
        if (auth === `Bearer ${coreKey}` && urlObj.searchParams.get("org_id") === coreOrg) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ projects: [{ id: "proj-core-only" }], pagination: null }),
          };
        }
        if (auth === `Bearer ${commentsKey}` && urlObj.searchParams.get("org_id") === commentsOrg) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ projects: [{ id: "proj-comments-only" }], pagination: null }),
          };
        }
        return { ok: false, status: 401 };
      }

      if (urlObj.pathname === "/api/v2/projects/proj-core-only/endpoints") {
        assert.equal(auth, `Bearer ${coreKey}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-abc", project_id: "proj-core-only", branch_id: "br-core" }],
          }),
        };
      }

      if (urlObj.pathname === "/api/v2/projects/proj-comments-only/endpoints") {
        assert.equal(auth, `Bearer ${commentsKey}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-comments-xyz", project_id: "proj-comments-only", branch_id: "br-comments" }],
          }),
        };
      }

      return { ok: false, status: 404 };
    };

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const prevEnv = {
      DATABASE_URL: process.env.DATABASE_URL,
      DATABASE_URL_COMMENTS: process.env.DATABASE_URL_COMMENTS,
      NEON_API_KEY_CORE: process.env.NEON_API_KEY_CORE,
      NEON_ORG_ID_CORE: process.env.NEON_ORG_ID_CORE,
      NEON_API_KEY: process.env.NEON_API_KEY,
      NEON_ORG_ID: process.env.NEON_ORG_ID,
    };
    process.env.DATABASE_URL = "postgres://u:p@ep-core-abc.sa-east-1.aws.neon.tech/core_db";
    process.env.DATABASE_URL_COMMENTS = "postgres://u:p@ep-comments-xyz.sa-east-1.aws.neon.tech/comments_db";
    process.env.NEON_API_KEY_CORE = coreKey;
    process.env.NEON_ORG_ID_CORE = coreOrg;
    process.env.NEON_API_KEY = commentsKey;
    process.env.NEON_ORG_ID = commentsOrg;

    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
      `);
      const logs = [];
      const res = await runCommentsDataMigration({
        dryRun: true,
        logger: { log: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(a.join(" ")) },
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl,
      });

      assert.equal(res.success, true);
      const coreProjectCalls = recordedCalls.filter((c) => c.pathname === "/api/v2/projects" && c.auth === `Bearer ${coreKey}`);
      const coreEndpointCalls = recordedCalls.filter((c) => c.pathname === "/api/v2/projects/proj-core-only/endpoints");
      assert.equal(coreProjectCalls.length, 1);
      assert.equal(coreProjectCalls[0].orgId, coreOrg);
      assert.equal(coreEndpointCalls.length, 1);
      assert.equal(coreEndpointCalls[0].auth, `Bearer ${coreKey}`);

      const logOutput = logs.join("\n");
      assert.equal(logOutput.includes(coreKey), false);
      assert.equal(logOutput.includes(coreOrg), false);
      assert.equal(logOutput.includes(commentsKey), false);
      assert.equal(logOutput.includes(commentsOrg), false);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 29: COMMENTS usa exclusivamente NEON_API_KEY e NEON_ORG_ID
  it("29. COMMENTS usa exclusivamente sua API Key e Organization ID", async () => {
    const coreKey = "napi_core_key_29";
    const coreOrg = "org-core-29";
    const commentsKey = "napi_comments_key_29";
    const commentsOrg = "org-comments-29";
    const recordedCalls = [];

    const fetchImpl = async (rawUrl, init) => {
      const urlObj = new URL(rawUrl);
      const auth = init?.headers?.Authorization;
      recordedCalls.push({ pathname: urlObj.pathname, orgId: urlObj.searchParams.get("org_id"), auth });

      if (urlObj.pathname === "/api/v2/projects") {
        if (auth === `Bearer ${coreKey}` && urlObj.searchParams.get("org_id") === coreOrg) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ projects: [{ id: "proj-core-29" }], pagination: null }),
          };
        }
        if (auth === `Bearer ${commentsKey}` && urlObj.searchParams.get("org_id") === commentsOrg) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ projects: [{ id: "proj-comments-29" }], pagination: null }),
          };
        }
        return { ok: false, status: 403 };
      }

      if (urlObj.pathname === "/api/v2/projects/proj-core-29/endpoints") {
        assert.equal(auth, `Bearer ${coreKey}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-core-29", project_id: "proj-core-29", branch_id: "br-core-29" }],
          }),
        };
      }

      if (urlObj.pathname === "/api/v2/projects/proj-comments-29/endpoints") {
        assert.equal(auth, `Bearer ${commentsKey}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-red-bar-b6s3z80b", project_id: "proj-comments-29", branch_id: "br-comments-29" }],
          }),
        };
      }

      return { ok: false, status: 404 };
    };

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
      `);
      const res = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-29.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-red-bar-b6s3z80b-pooler.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl,
      });

      assert.equal(res.success, true);
      const commentsProjectCalls = recordedCalls.filter((c) => c.pathname === "/api/v2/projects" && c.auth === `Bearer ${commentsKey}`);
      const commentsEndpointCalls = recordedCalls.filter((c) => c.pathname === "/api/v2/projects/proj-comments-29/endpoints");
      assert.equal(commentsProjectCalls.length, 1);
      assert.equal(commentsProjectCalls[0].orgId, commentsOrg);
      assert.equal(commentsEndpointCalls.length, 1);
      assert.equal(commentsEndpointCalls[0].auth, `Bearer ${commentsKey}`);
      assert.equal(
        recordedCalls.some((c) => c.pathname === "/api/v2/projects/proj-comments-29/endpoints" && c.auth === `Bearer ${coreKey}`),
        false
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 30: Falha de autenticação de um projeto não provoca fallback para a chave do outro
  it("30. Falha de autenticação ou ausência de chave de um projeto não provoca fallback para a chave do outro", async () => {
    const coreKey = "napi_core_key_30";
    const coreOrg = "org-core-30";
    const commentsKey = "napi_comments_key_30";
    const commentsOrg = "org-comments-30";

    // 30a. CORE falha com HTTP 401 -> aborta imediatamente, sem tentar usar chave de COMMENTS
    const callsWhenCoreFails = [];
    const fetchCoreUnauthorized = async (rawUrl, init) => {
      callsWhenCoreFails.push({ url: rawUrl, auth: init?.headers?.Authorization });
      return { ok: false, status: 401 };
    };

    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-30.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-30.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        fetchImpl: fetchCoreUnauthorized,
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("(CORE)") &&
        err.message.includes("HTTP 401") &&
        err.message.includes("NEON_API_KEY_CORE")
    );
    assert.equal(callsWhenCoreFails.length, 1);
    assert.equal(callsWhenCoreFails[0].auth, `Bearer ${coreKey}`);

    // 30b. COMMENTS falha com HTTP 403 -> aborta imediatamente, sem tentar usar chave de CORE
    const callsWhenCommentsFails = [];
    const fetchCommentsForbidden = async (rawUrl, init) => {
      const urlObj = new URL(rawUrl);
      const auth = init?.headers?.Authorization;
      callsWhenCommentsFails.push({ pathname: urlObj.pathname, auth });

      if (auth === `Bearer ${coreKey}`) {
        if (urlObj.pathname === "/api/v2/projects") {
          return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-core-30" }], pagination: null }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ endpoints: [{ id: "ep-core-30", project_id: "proj-core-30", branch_id: "br-core" }] }),
        };
      }
      return { ok: false, status: 403 };
    };

    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-30.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-30.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        fetchImpl: fetchCommentsForbidden,
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("(COMMENTS)") &&
        err.message.includes("HTTP 403") &&
        err.message.includes("NEON_API_KEY")
    );
    const commentsAttempts = callsWhenCommentsFails.filter((c) => c.auth === `Bearer ${commentsKey}`);
    assert.equal(commentsAttempts.length, 1);
    assert.equal(
      callsWhenCommentsFails.some((c) => c.pathname === "/api/v2/projects" && c.auth === `Bearer ${coreKey}` && callsWhenCommentsFails.indexOf(c) > 1),
      false
    );

    // 30c. NEON_API_KEY_CORE ausente com NEON_API_KEY presente -> bloqueio sem fallback e sem HTTP
    let httpCalls = 0;
    const prevCoreKey = process.env.NEON_API_KEY_CORE;
    const prevCoreOrg = process.env.NEON_ORG_ID_CORE;
    delete process.env.NEON_API_KEY_CORE;
    delete process.env.NEON_ORG_ID_CORE;
    try {
      await assert.rejects(
        runCommentsDataMigration({
          coreUrl: "postgres://u:p@ep-core-30.sa-east-1.aws.neon.tech/core_db",
          commentsUrl: "postgres://u:p@ep-comments-30.sa-east-1.aws.neon.tech/comments_db",
          coreNeonOrgId: coreOrg,
          neonApiKey: commentsKey,
          neonOrgId: commentsOrg,
          dryRun: true,
          logger: { log: () => {}, error: () => {} },
          fetchImpl: async () => {
            httpCalls += 1;
            return { ok: false, status: 500 };
          },
        }),
        (err) =>
          err instanceof CommentsMigrationError &&
          err.message.includes("(CORE)") &&
          err.message.includes("NEON_API_KEY_CORE")
      );
      assert.equal(httpCalls, 0);
    } finally {
      if (prevCoreKey !== undefined) process.env.NEON_API_KEY_CORE = prevCoreKey;
      if (prevCoreOrg !== undefined) process.env.NEON_ORG_ID_CORE = prevCoreOrg;
    }
  });

  // Teste 31: Endpoint não encontrado identifica corretamente o projeto consultado (CORE vs COMMENTS)
  it("31. Endpoint não encontrado identifica corretamente o projeto consultado", async () => {
    const coreKey = "napi_core_key_31";
    const coreOrg = "org-core-31";
    const commentsKey = "napi_comments_key_31";
    const commentsOrg = "org-comments-31";

    const fetchMissingInComments = async (rawUrl, init) => {
      const urlObj = new URL(rawUrl);
      const auth = init?.headers?.Authorization;
      if (urlObj.pathname === "/api/v2/projects") {
        if (auth === `Bearer ${coreKey}`) {
          return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-core-31" }], pagination: null }) };
        }
        return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-other-31" }], pagination: null }) };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-core-31/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ endpoints: [{ id: "ep-core-31", project_id: "proj-core-31", branch_id: "br-1" }] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ endpoints: [] }) };
    };

    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-31.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-red-bar-b6s3z80b.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        fetchImpl: fetchMissingInComments,
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("(COMMENTS)") &&
        err.message.includes("ep-red-bar-b6s3z80b") &&
        err.message.includes("NEON_API_KEY") &&
        err.message.includes("NEON_ORG_ID") &&
        !err.message.includes(commentsKey) &&
        !err.message.includes(commentsOrg)
    );

    const fetchMissingInCore = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-other-core" }], pagination: null }) };
      }
      return { ok: true, status: 200, json: async () => ({ endpoints: [] }) };
    };

    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-missing.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-31.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        fetchImpl: fetchMissingInCore,
      }),
      (err) =>
        err instanceof CommentsMigrationError &&
        err.message.includes("(CORE)") &&
        err.message.includes("ep-core-missing") &&
        err.message.includes("NEON_API_KEY_CORE") &&
        err.message.includes("NEON_ORG_ID_CORE") &&
        !err.message.includes(coreKey) &&
        !err.message.includes(coreOrg)
    );
  });

  // Teste 32: Organizações diferentes são suportadas
  it("32. Organizações diferentes são suportadas para CORE e COMMENTS", async () => {
    const coreKey = "napi_core_org_a";
    const coreOrg = "org-neon-alpha-100";
    const commentsKey = "napi_comments_org_b";
    const commentsOrg = "org-neon-beta-200";
    const seenPairs = new Set();

    const fetchImpl = async (rawUrl, init) => {
      const urlObj = new URL(rawUrl);
      const auth = init?.headers?.Authorization;
      if (urlObj.pathname === "/api/v2/projects") {
        const orgParam = urlObj.searchParams.get("org_id");
        seenPairs.add(`${auth}|${orgParam}`);
        if (auth === `Bearer ${coreKey}` && orgParam === coreOrg) {
          return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-alpha" }], pagination: null }) };
        }
        if (auth === `Bearer ${commentsKey}` && orgParam === commentsOrg) {
          return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-beta" }], pagination: null }) };
        }
        return { ok: false, status: 400 };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-alpha/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ endpoints: [{ id: "ep-core-alpha", project_id: "proj-alpha", branch_id: "br-a" }] }),
        };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-beta/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ endpoints: [{ id: "ep-comments-beta", project_id: "proj-beta", branch_id: "br-b" }] }),
        };
      }
      return { ok: false, status: 404 };
    };

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
      `);
      const res = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-alpha-pooler.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-beta-pooler.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl,
      });

      assert.equal(res.success, true);
      assert.equal(res.dryRun, true);
      assert.deepEqual([...seenPairs].sort(), [
        `Bearer ${commentsKey}|${commentsOrg}`,
        `Bearer ${coreKey}|${coreOrg}`,
      ]);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 33: CORE e COMMENTS não podem ser identificados como o mesmo banco
  it("33. CORE e COMMENTS não podem ser identificados como o mesmo banco ou projeto", async () => {
    const coreKey = "napi_core_key_33";
    const coreOrg = "org-core-33";
    const commentsKey = "napi_comments_key_33";
    const commentsOrg = "org-comments-33";

    const fetchSameProject = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-identical-999" }], pagination: null }) };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-identical-999/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [
              { id: "ep-core-same", project_id: "proj-identical-999", branch_id: "br-1" },
              { id: "ep-comments-same", project_id: "proj-identical-999", branch_id: "br-2" },
            ],
          }),
        };
      }
      return { ok: false, status: 404 };
    };

    await assert.rejects(
      runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-same.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-same.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        fetchImpl: fetchSameProject,
      }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE ISOLAMENTO EFETIVO")
    );
  });

  // Teste 34: Dry-run continua estritamente somente leitura com credenciais separadas
  it("34. Dry-run permanece estritamente somente leitura sem INSERT/UPDATE/DELETE", async () => {
    const coreKey = "napi_core_ro_34";
    const coreOrg = "org-core-ro-34";
    const commentsKey = "napi_comments_ro_34";
    const commentsOrg = "org-comments-ro-34";
    const executedCoreQueries = [];
    const executedCommentsQueries = [];

    const fetchImpl = async (rawUrl, init) => {
      const urlObj = new URL(rawUrl);
      const auth = init?.headers?.Authorization;
      if (urlObj.pathname === "/api/v2/projects") {
        if (auth === `Bearer ${coreKey}`) {
          return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-core-34" }], pagination: null }) };
        }
        return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-comments-34" }], pagination: null }) };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-core-34/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ endpoints: [{ id: "ep-core-34", project_id: "proj-core-34", branch_id: "br-1" }] }),
        };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-comments-34/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ endpoints: [{ id: "ep-comments-34", project_id: "proj-comments-34", branch_id: "br-2" }] }),
        };
      }
      return { ok: false, status: 404 };
    };

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`
        CREATE TABLE "comment" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_like" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_report" ("id" text PRIMARY KEY);
        CREATE TABLE "comment_typing" ("userId" text PRIMARY KEY);
        INSERT INTO "comment" ("id") VALUES ('c-readonly-1');
      `);
      await commentsPg.exec(`CREATE TABLE "comment" ("id" text PRIMARY KEY);`);

      const basePoolFactory = createMockPoolFactory(corePg, commentsPg);
      const trackingPoolFactory = (url, role) => {
        const pool = basePoolFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "core") executedCoreQueries.push(text);
                else executedCommentsQueries.push(text);
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const res = await runCommentsDataMigration({
        coreUrl: "postgres://u:p@ep-core-34.sa-east-1.aws.neon.tech/core_db",
        commentsUrl: "postgres://u:p@ep-comments-34.sa-east-1.aws.neon.tech/comments_db",
        coreNeonApiKey: coreKey,
        coreNeonOrgId: coreOrg,
        neonApiKey: commentsKey,
        neonOrgId: commentsOrg,
        dryRun: true,
        logger: { log: () => {}, error: () => {} },
        poolFactory: trackingPoolFactory,
        fetchImpl,
      });

      assert.equal(res.success, true);
      assert.equal(res.dryRun, true);
      assert.equal(res.stats.core.comments, 1);
      assert.equal(
        executedCoreQueries.includes("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"),
        true
      );
      assert.equal(executedCommentsQueries.some((q) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/i.test(q)), false);
      assert.equal(executedCoreQueries.some((q) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/i.test(q)), false);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });
});

function createTwoProjectMockFetch() {
  return async (rawUrl, init) => {
    const urlObj = new URL(rawUrl);
    const auth = init?.headers?.Authorization;
    if (urlObj.pathname === "/api/v2/projects") {
      if (auth === "Bearer core_key_tx") {
        return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-core-tx" }], pagination: null }) };
      }
      if (auth === "Bearer comments_key_tx") {
        return { ok: true, status: 200, json: async () => ({ projects: [{ id: "proj-comments-tx" }], pagination: null }) };
      }
      return { ok: false, status: 401 };
    }
    if (urlObj.pathname === "/api/v2/projects/proj-core-tx/endpoints") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ endpoints: [{ id: "ep-core-tx", project_id: "proj-core-tx", branch_id: "br-c" }] }),
      };
    }
    if (urlObj.pathname === "/api/v2/projects/proj-comments-tx/endpoints") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ endpoints: [{ id: "ep-comments-tx", project_id: "proj-comments-tx", branch_id: "br-m" }] }),
      };
    }
    return { ok: false, status: 404 };
  };
}

async function initFullCommentsSchema(pgInstance, { withForeignKeys = false } = {}) {
  const parentRef = withForeignKeys ? `references "comment" ("id") on delete cascade` : "";
  const commentRef = withForeignKeys ? `references "comment" ("id") on delete cascade` : "";

  await pgInstance.exec(`
    CREATE TABLE "comment" (
      "id" text PRIMARY KEY,
      "userId" text NOT NULL,
      "animeId" text NOT NULL,
      "episodeId" text NOT NULL,
      "content" text NOT NULL,
      "parentId" text ${parentRef},
      "isSpoiler" boolean NOT NULL DEFAULT false,
      "imageUrl" text,
      "createdAt" timestamptz DEFAULT now() NOT NULL,
      "updatedAt" timestamptz DEFAULT now() NOT NULL
    );
    CREATE TABLE "comment_like" (
      "id" text PRIMARY KEY,
      "commentId" text NOT NULL ${commentRef},
      "userId" text NOT NULL,
      "type" text NOT NULL DEFAULT 'like',
      "createdAt" timestamptz DEFAULT now() NOT NULL,
      CONSTRAINT "comment_like_unique" UNIQUE ("commentId", "userId")
    );
    CREATE TABLE "comment_report" (
      "id" text PRIMARY KEY,
      "commentId" text NOT NULL ${commentRef},
      "userId" text NOT NULL,
      "reason" text NOT NULL,
      "status" text NOT NULL DEFAULT 'pending',
      "resolvedAt" timestamptz,
      "resolvedBy" text,
      "createdAt" timestamptz DEFAULT now() NOT NULL,
      CONSTRAINT "comment_report_unique" UNIQUE ("commentId", "userId")
    );
    CREATE TABLE "comment_typing" (
      "animeId" text NOT NULL,
      "episodeId" text NOT NULL,
      "userId" text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("animeId", "episodeId", "userId")
    );
  `);
}

const TX_BASE_PARAMS = {
  coreUrl: "postgres://u:p@ep-core-tx.sa-east-1.aws.neon.tech/core_db",
  commentsUrl: "postgres://u:p@ep-comments-tx.sa-east-1.aws.neon.tech/comments_db",
  coreNeonApiKey: "core_key_tx",
  coreNeonOrgId: "org-core-tx",
  neonApiKey: "comments_key_tx",
  neonOrgId: "org-comments-tx",
  logger: { log: () => {}, error: () => {} },
};

describe("Transactional Integrity, Topological Sort, Advisory Lock & Idempotency", () => {
  // Teste 35: Snapshot REPEATABLE READ READ ONLY no CORE
  it("35. Snapshot REPEATABLE READ READ ONLY no CORE", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const coreQueries = [];

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const spyFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "core") coreQueries.push(text);
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: spyFactory,
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      assert.equal(
        coreQueries.includes("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"),
        true
      );
      assert.equal(coreQueries.includes("ROLLBACK"), true);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 36: Comentários com três ou mais níveis hierárquicos
  it("36. Comentários com três ou mais níveis hierárquicos em ordem embaralhada", async () => {
    // Teste unitário determinístico de ordenação topológica
    const scrambled = [
      { id: "lvl4", parentId: "lvl3", createdAt: "2026-01-01T00:01:00Z" },
      { id: "lvl2", parentId: "lvl1", createdAt: "2026-01-01T00:02:00Z" },
      { id: "lvl3", parentId: "lvl2", createdAt: "2026-01-01T00:03:00Z" },
      { id: "lvl1", parentId: null, createdAt: "2026-01-01T00:04:00Z" },
    ];
    const sorted = sortCommentsTopologically(scrambled);
    assert.deepEqual(
      sorted.map((r) => r.id),
      ["lvl1", "lvl2", "lvl3", "lvl4"]
    );

    // Integração real com FK no PGlite (4 níveis hierárquicos inseridos em ordem inversa na origem)
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      // Inserido fora de ordem na origem: folha mais antiga que a raiz!
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId", "createdAt", "updatedAt") VALUES
        ('c-lvl4', 'u4', 'a1', 'e1', 'nivel 4', 'c-lvl3', '2026-01-01T00:00:01Z', '2026-01-01T00:00:01Z'),
        ('c-lvl3', 'u3', 'a1', 'e1', 'nivel 3', 'c-lvl2', '2026-01-01T00:00:02Z', '2026-01-01T00:00:02Z'),
        ('c-lvl2', 'u2', 'a1', 'e1', 'nivel 2', 'c-lvl1', '2026-01-01T00:00:03Z', '2026-01-01T00:00:03Z'),
        ('c-lvl1', 'u1', 'a1', 'e1', 'nivel 1', NULL, '2026-01-01T00:00:04Z', '2026-01-01T00:00:04Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      assert.equal(res.stats.core.comments, 4);
      assert.equal(res.stats.transferred.comments, 4);
      assert.equal(res.stats.validated.comments, 4);

      const dest = await commentsPg.query(`SELECT "id", "parentId" FROM "comment" ORDER BY "id" ASC;`);
      assert.equal(dest.rows.length, 4);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 37: Pais inexistentes
  it("37. Referência a pai inexistente aborta antes de escrever", async () => {
    assert.throws(
      () =>
        sortCommentsTopologically([
          { id: "orphan", parentId: "missing-parent", createdAt: "2026-01-01T00:00:00Z" },
        ]),
      (err) => err instanceof CommentsMigrationError && err.message.includes("pai inexistente")
    );

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId") VALUES
        ('root-ok', 'u1', 'a1', 'e1', 'ok', NULL),
        ('orphan-1', 'u2', 'a1', 'e1', 'broken', 'ghost-parent');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("pai inexistente")
      );

      const destCount = await commentsPg.query(`SELECT count(*)::int as count FROM "comment";`);
      assert.equal(destCount.rows[0].count, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 38: Ciclos na hierarquia
  it("38. Ciclos na hierarquia são detectados e abortam a migração", async () => {
    assert.throws(
      () =>
        sortCommentsTopologically([
          { id: "self", parentId: "self", createdAt: "2026-01-01T00:00:00Z" },
        ]),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Ciclo detectado")
    );

    assert.throws(
      () =>
        sortCommentsTopologically([
          { id: "a", parentId: "c", createdAt: "2026-01-01T00:00:00Z" },
          { id: "b", parentId: "a", createdAt: "2026-01-01T00:01:00Z" },
          { id: "c", parentId: "b", createdAt: "2026-01-01T00:02:00Z" },
        ]),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Ciclo detectado")
    );

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId") VALUES
        ('c-a', 'u1', 'a1', 'e1', 'A', 'c-b'),
        ('c-b', 'u2', 'a1', 'e1', 'B', 'c-a');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("Ciclo detectado")
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 39: Registro existente e equivalente
  it("39. Registro existente e integralmente equivalente é aceito como já migrado sem sobrescrita", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      const seedSql = `
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'comentario identico', NULL, false, NULL, '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z');
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('l1', 'c1', 'u2', 'like', '2026-02-01T10:05:00.000Z');
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt") VALUES
        ('r1', 'c1', 'u3', 'spam', 'resolved', '2026-02-01T11:00:00.000Z', 'mod1', '2026-02-01T10:10:00.000Z');
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u4', '2026-02-01T10:15:00.000Z', '2026-02-01T10:14:00.000Z');
      `;
      await corePg.exec(seedSql);
      await commentsPg.exec(seedSql);

      // Registro preexistente válido exclusivo do destino deve ser preservado intacto
      await commentsPg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('dest-only', 'u9', 'a9', 'e9', 'preexistente valido', '2026-02-02T00:00:00.000Z', '2026-02-02T00:00:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      assert.deepEqual(res.stats.transferred, { comments: 0, likes: 0, reports: 0, typing: 0 });
      assert.deepEqual(res.stats.existing, { comments: 1, likes: 1, reports: 1, typing: 1 });
      assert.deepEqual(res.stats.validated, { comments: 1, likes: 1, reports: 1, typing: 1 });

      const destExtra = await commentsPg.query(`SELECT "content" FROM "comment" WHERE "id" = 'dest-only';`);
      assert.equal(destExtra.rows[0].content, "preexistente valido");
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 40: Mesmo ID com conteúdo divergente
  it("40. Mesmo ID com conteúdo divergente em comment aborta e não sobrescreve destino", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-div', 'u1', 'a1', 'e1', 'conteudo CORE', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z');
      `);
      await commentsPg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-div', 'u1', 'a1', 'e1', 'conteudo COMMENTS diferente', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("CONFLITO SEMÂNTICO (comment)")
      );

      const dest = await commentsPg.query(`SELECT "content" FROM "comment" WHERE "id" = 'c-div';`);
      assert.equal(dest.rows[0].content, "conteudo COMMENTS diferente");
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 41: Conflito na chave única de likes
  it("41. Conflito na chave única (commentId, userId) de comment_like aborta", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      const commentSeed = `
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'post', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z');
      `;
      await corePg.exec(commentSeed);
      await commentsPg.exec(commentSeed);

      await corePg.exec(`
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('like-core-id', 'c1', 'u2', 'like', '2026-02-01T10:05:00.000Z');
      `);
      await commentsPg.exec(`
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('like-dest-other-id', 'c1', 'u2', 'dislike', '2026-02-01T10:05:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("CONFLITO SEMÂNTICO (comment_like)")
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 42: Conflito na chave única de reports
  it("42. Conflito na chave única (commentId, userId) de comment_report aborta", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      const commentSeed = `
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'post', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z');
      `;
      await corePg.exec(commentSeed);
      await commentsPg.exec(commentSeed);

      await corePg.exec(`
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "createdAt") VALUES
        ('rep-1', 'c1', 'u3', 'spoiler', 'pending', '2026-02-01T10:10:00.000Z');
      `);
      await commentsPg.exec(`
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "createdAt") VALUES
        ('rep-1', 'c1', 'u3', 'spoiler', 'resolved', '2026-02-01T10:10:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("CONFLITO SEMÂNTICO (comment_report)")
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 43: Conflito na chave única de typing
  it("43. Conflito na chave única (animeId, episodeId, userId) de comment_typing aborta", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await corePg.exec(`
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u4', '2026-02-01T10:20:00.000Z', '2026-02-01T10:15:00.000Z');
      `);
      await commentsPg.exec(`
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u4', '2026-02-01T10:25:00.000Z', '2026-02-01T10:15:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("CONFLITO SEMÂNTICO (comment_typing)")
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 44: Advisory lock COMMENTS adquirido dentro da transação antes de qualquer escrita
  it("44. Advisory lock pg_advisory_xact_lock(884192038473) adquirido após BEGIN e antes de escritas", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const commentsQueries = [];

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-lock-1', 'u1', 'a1', 'e1', 'teste lock');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const spyFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments") commentsQueries.push(text);
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: spyFactory,
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      const beginIdx = commentsQueries.indexOf("BEGIN");
      const lockIdx = commentsQueries.findIndex((q) =>
        q.includes(`pg_advisory_xact_lock(${COMMENTS_DATA_MIGRATION_LOCK_ID})`)
      );
      const firstInsertIdx = commentsQueries.findIndex((q) => q.includes("INSERT INTO"));
      const commitIdx = commentsQueries.indexOf("COMMIT");

      assert.notEqual(beginIdx, -1);
      assert.notEqual(lockIdx, -1);
      assert.notEqual(firstInsertIdx, -1);
      assert.notEqual(commitIdx, -1);
      assert.equal(beginIdx < lockIdx && lockIdx < firstInsertIdx && firstInsertIdx < commitIdx, true);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 45: Falha na aquisição do advisory lock aborta sem escrever
  it("45. Falha na aquisição do advisory lock aborta e faz rollback sem escrever", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const commentsQueries = [];

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-nolock-1', 'u1', 'a1', 'e1', 'nao deve escrever');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const lockFailFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments") {
                  commentsQueries.push(text);
                  if (text.includes(`pg_advisory_xact_lock(${COMMENTS_DATA_MIGRATION_LOCK_ID})`)) {
                    throw new Error("lock_not_available");
                  }
                }
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: lockFailFactory,
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE CONCORRÊNCIA")
      );

      assert.equal(commentsQueries.some((q) => q.includes("INSERT INTO")), false);
      assert.equal(commentsQueries.includes("ROLLBACK"), true);
      const destCount = await commentsPg.query(`SELECT count(*)::int as count FROM "comment";`);
      assert.equal(destCount.rows[0].count, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 46: Rollback integral diante de divergência após inserções anteriores
  it("46. Rollback integral diante de divergência posterior preserva destino intacto", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      // comment c-new-1 seria inserido primeiro, mas comment_typing diverge depois -> ROLLBACK total
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-new-1', 'u1', 'a1', 'e1', 'novo comentario', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z');
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('l-new-1', 'c-new-1', 'u2', 'like', '2026-02-01T10:05:00.000Z');
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u9', '2026-02-01T10:30:00.000Z', '2026-02-01T10:20:00.000Z');
      `);
      await commentsPg.exec(`
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u9', '2026-02-01T10:45:00.000Z', '2026-02-01T10:20:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        CommentsMigrationError
      );

      // c-new-1 e l-new-1 NÃO podem permanecer persistidos após ROLLBACK
      const destComments = await commentsPg.query(`SELECT count(*)::int as count FROM "comment";`);
      const destLikes = await commentsPg.query(`SELECT count(*)::int as count FROM "comment_like";`);
      assert.equal(destComments.rows[0].count, 0);
      assert.equal(destLikes.rows[0].count, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 47: Validação de todos os registros acontece antes do COMMIT
  it("47. Validação individual de todos os registros ocorre antes do COMMIT", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const commentsQueries = [];

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-pre-1', 'u1', 'a1', 'e1', 'ok');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const spyFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments") commentsQueries.push(text);
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: spyFactory,
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      assert.equal(res.validation.preCommitVerified, true);
      const commitIdx = commentsQueries.indexOf("COMMIT");
      assert.notEqual(commitIdx, -1);

      const postCommitSelects = commentsQueries
        .slice(commitIdx + 1)
        .filter((q) => q.includes("FROM \"comment"));
      assert.equal(postCommitSelects.length, 0);

      // As leituras de verificação das 4 tabelas ocorrem após os INSERTs e antes do COMMIT
      const preCommitWindow = commentsQueries.slice(0, commitIdx);
      const commentSelects = preCommitWindow.filter((q) => q.includes(`FROM "comment"`));
      const likeSelects = preCommitWindow.filter((q) => q.includes(`FROM "comment_like"`));
      const reportSelects = preCommitWindow.filter((q) => q.includes(`FROM "comment_report"`));
      const typingSelects = preCommitWindow.filter((q) => q.includes(`FROM "comment_typing"`));
      assert.equal(commentSelects.length >= 2, true);
      assert.equal(likeSelects.length >= 2, true);
      assert.equal(reportSelects.length >= 2, true);
      assert.equal(typingSelects.length >= 2, true);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 48: Verificação das quatro tabelas e estatísticas reais
  it("48. Verificação completa das quatro tabelas e estatísticas separadas", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'raiz', NULL, false, NULL, '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
        ('c2', 'u2', 'a1', 'e1', 'resposta', 'c1', true, 'https://img.example/1.png', '2026-03-01T00:01:00.000Z', '2026-03-01T00:01:00.000Z');
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('l1', 'c1', 'u3', 'like', '2026-03-01T00:02:00.000Z'),
        ('l2', 'c2', 'u4', 'dislike', '2026-03-01T00:03:00.000Z');
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt") VALUES
        ('r1', 'c2', 'u5', 'spoiler sem tag', 'pending', NULL, NULL, '2026-03-01T00:04:00.000Z');
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u6', '2026-03-01T00:10:00.000Z', '2026-03-01T00:05:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      assert.deepEqual(res.stats.core, { comments: 2, likes: 2, reports: 1, typing: 1 });
      assert.deepEqual(res.stats.transferred, { comments: 2, likes: 2, reports: 1, typing: 1 });
      assert.deepEqual(res.stats.existing, { comments: 0, likes: 0, reports: 0, typing: 0 });
      assert.deepEqual(res.stats.validated, { comments: 2, likes: 2, reports: 1, typing: 1 });
      assert.deepEqual(res.validation, {
        commentsMatch: true,
        likesMatch: true,
        reportsMatch: true,
        typingMatch: true,
        preCommitVerified: true,
      });
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 49: Segunda execução idempotente
  it("49. Segunda execução é totalmente idempotente sem duplicações ou erros", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId", "createdAt", "updatedAt") VALUES
        ('c1', 'u1', 'a1', 'e1', 'primeiro', NULL, '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'),
        ('c2', 'u2', 'a1', 'e1', 'segundo', 'c1', '2026-03-01T00:01:00.000Z', '2026-03-01T00:01:00.000Z');
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('l1', 'c1', 'u2', 'like', '2026-03-01T00:02:00.000Z');
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "createdAt") VALUES
        ('r1', 'c2', 'u3', 'ofensa', 'pending', '2026-03-01T00:03:00.000Z');
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u4', '2026-03-01T00:10:00.000Z', '2026-03-01T00:04:00.000Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const run1 = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(run1.success, true);
      assert.deepEqual(run1.stats.transferred, { comments: 2, likes: 1, reports: 1, typing: 1 });

      const run2 = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(run2.success, true);
      assert.deepEqual(run2.stats.transferred, { comments: 0, likes: 0, reports: 0, typing: 0 });
      assert.deepEqual(run2.stats.existing, { comments: 2, likes: 1, reports: 1, typing: 1 });
      assert.deepEqual(run2.stats.validated, { comments: 2, likes: 1, reports: 1, typing: 1 });
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 50: CORE sem qualquer operação de escrita
  it("50. CORE permanece estritamente READ ONLY sem qualquer operação de escrita", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const coreQueries = [];

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-ro-1', 'u1', 'a1', 'e1', 'origem intacta');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const spyFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "core") coreQueries.push(text);
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: spyFactory,
        fetchImpl: createTwoProjectMockFetch(),
      });

      assert.equal(res.success, true);
      assert.equal(
        coreQueries[0],
        "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
      );
      assert.equal(
        coreQueries.some((q) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|COMMIT)\b/i.test(q)),
        false
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 51: Nenhum sucesso quando a integridade pré-commit falhar
  it("51. Nunca retorna success: true quando validação de integridade pré-commit falhar", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    let commitCalled = false;

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-int-1', 'u1', 'a1', 'e1', 'esperado');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      let commentSelectCount = 0;
      const corruptVerifyFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments") {
                  if (text === "COMMIT") commitCalled = true;
                  if (typeof text === "string" && text.includes(`FROM "comment";`)) {
                    commentSelectCount += 1;
                    // Na leitura de verificação pré-COMMIT (2ª leitura de comment no destino), simula registro ausente
                    if (commentSelectCount === 2) {
                      return { rows: [] };
                    }
                  }
                }
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: corruptVerifyFactory,
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("FALHA DE VALIDAÇÃO PRÉ-COMMIT")
      );

      assert.equal(commitCalled, false);
      const destCount = await commentsPg.query(`SELECT count(*)::int as count FROM "comment";`);
      assert.equal(destCount.rows[0].count, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 52: Liberação de pools e clientes após erros sem mascarar a causa original
  it("52. Libera clientes e pools após erros preservando a causa original", async () => {
    const events = [];

    const poolFactory = (_url, role) => ({
      connect: async () => ({
        query: async (text) => {
          if (typeof text === "string" && text.includes("current_database()")) {
            return { rows: [{ db_name: `${role}_db` }] };
          }
          if (typeof text === "string" && text.includes("pg_trigger")) {
            return {
              rows: ["comment", "comment_like", "comment_report", "comment_typing"].map((tableName) => ({
                table_name: tableName,
                trigger_name: `guard_${tableName}`,
                tgtype: 2 | 4 | 8 | 16,
                tgenabled: "O",
                proc_src: "BEGIN RAISE EXCEPTION 'locked'; END;",
              })),
            };
          }
          if (role === "core" && text.includes(`FROM "comment"`)) {
            throw new Error("falha simulada na leitura do CORE");
          }
          if (role === "core" && text === "ROLLBACK") {
            throw new Error("falha secundaria no rollback");
          }
          return { rows: [] };
        },
        release: () => {
          events.push(`release:${role}`);
          if (role === "comments") {
            throw new Error("falha secundaria no release");
          }
        },
      }),
      end: async () => {
        events.push(`end:${role}`);
      },
    });

    await assert.rejects(
      runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory,
        fetchImpl: createTwoProjectMockFetch(),
      }),
      /falha simulada na leitura do CORE/
    );

    assert.equal(events.includes("release:core"), true);
    assert.equal(events.includes("release:comments"), true);
    assert.equal(events.includes("end:core"), true);
    assert.equal(events.includes("end:comments"), true);
  });
});

describe("Audit Blockers: Microseconds, Timezones, Freeze/Guard Provability, DB Identity & Pagination", () => {
  // Teste 53: Timestamps diferindo apenas em microssegundos não são colapsados para ms e geram conflito quando divergentes
  it("53. Timestamps diferindo apenas em microssegundos preservam precisão e detectam divergência", async () => {
    const usA = "2026-05-01T12:34:56.123456Z";
    const usB = "2026-05-01T12:34:56.123457Z";
    const parsedA = parseTimestampToUtcMicros(usA, "t.a", { rejectDate: true });
    const parsedB = parseTimestampToUtcMicros(usB, "t.b", { rejectDate: true });
    assert.equal(parsedB - parsedA, 1n);
    assert.equal(formatUtcMicrosIso(parsedA), usA);
    assert.equal(formatUtcMicrosIso(parsedB), usB);

    // Ordenação topológica distingue diferença de 1 microssegundo
    const ordered = sortCommentsTopologically([
      { id: "c-us-2", parentId: null, createdAt: usB },
      { id: "c-us-1", parentId: null, createdAt: usA },
    ]);
    assert.deepEqual(
      ordered.map((c) => c.id),
      ["c-us-1", "c-us-2"]
    );

    // Integração PGlite: diferença de 1 microssegundo entre CORE e COMMENTS deve abortar como CONFLITO SEMÂNTICO
    const scenarios = [
      {
        label: "comment",
        seedCore: `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES ('c-us', 'u1', 'a1', 'e1', 'msg', '${usA}', '${usA}');`,
        seedDest: `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES ('c-us', 'u1', 'a1', 'e1', 'msg', '${usB}', '${usA}');`,
        expectedErr: "CONFLITO SEMÂNTICO (comment)",
      },
      {
        label: "comment_like",
        seedCore: `
          INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES ('c-us', 'u1', 'a1', 'e1', 'msg', '${usA}', '${usA}');
          INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES ('l-us', 'c-us', 'u2', 'like', '${usA}');
        `,
        seedDest: `
          INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES ('c-us', 'u1', 'a1', 'e1', 'msg', '${usA}', '${usA}');
          INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES ('l-us', 'c-us', 'u2', 'like', '${usB}');
        `,
        expectedErr: "CONFLITO SEMÂNTICO (comment_like)",
      },
      {
        label: "comment_report",
        seedCore: `
          INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES ('c-us', 'u1', 'a1', 'e1', 'msg', '${usA}', '${usA}');
          INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt") VALUES ('r-us', 'c-us', 'u3', 'spam', 'resolved', '${usA}', 'mod1', '${usA}');
        `,
        seedDest: `
          INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES ('c-us', 'u1', 'a1', 'e1', 'msg', '${usA}', '${usA}');
          INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt") VALUES ('r-us', 'c-us', 'u3', 'spam', 'resolved', '${usB}', 'mod1', '${usA}');
        `,
        expectedErr: "CONFLITO SEMÂNTICO (comment_report)",
      },
      {
        label: "comment_typing",
        seedCore: `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES ('a1', 'e1', 'u4', '${usA}', '${usA}');`,
        seedDest: `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES ('a1', 'e1', 'u4', '${usB}', '${usA}');`,
        expectedErr: "CONFLITO SEMÂNTICO (comment_typing)",
      },
    ];

    for (const sc of scenarios) {
      const corePg = new PGlite();
      const commentsPg = new PGlite();
      try {
        await initFullCommentsSchema(corePg);
        await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
        await corePg.exec(sc.seedCore);
        await commentsPg.exec(sc.seedDest);
        await enableCoreWriteFreeze(corePg);
        await enableCommentsMaintenanceGuard(commentsPg);

        await assert.rejects(
          runCommentsDataMigration({
            ...TX_BASE_PARAMS,
            dryRun: false,
            poolFactory: createMockPoolFactory(corePg, commentsPg),
            fetchImpl: createTwoProjectMockFetch(),
          }),
          (err) => err instanceof CommentsMigrationError && err.message.includes(sc.expectedErr),
          `Deveria detectar divergência de 1 microssegundo em ${sc.label}`
        );
      } finally {
        await corePg.close();
        await commentsPg.close();
      }
    }
  });

  // Teste 54: Preservação integral de 6 dígitos fracionários após inserção/releitura e rejeição de Date
  it("54. Preserva os 6 dígitos fracionários nas 4 tabelas após inserção e rejeita conversão para Date", async () => {
    assert.throws(
      () => parseTimestampToUtcMicros(new Date("2026-05-01T12:00:00.123Z"), "comment.createdAt", { rejectDate: true }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Date")
    );

    const ts1 = "2026-05-01T10:20:30.987654Z";
    const ts2 = "2026-05-01T10:20:31.000001Z";
    const ts3 = "2026-05-01T10:20:32.500009Z";
    const ts4 = "2026-05-01T10:20:33.040506Z";
    const ts5 = "2026-05-01T10:20:34.777888Z";

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-6d', 'u1', 'a1', 'e1', 'precisao total', '${ts1}', '${ts2}');
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt") VALUES
        ('l-6d', 'c-6d', 'u2', 'like', '${ts2}');
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt") VALUES
        ('r-6d', 'c-6d', 'u3', 'spam', 'resolved', '${ts3}', 'mod-us', '${ts2}');
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u4', '${ts5}', '${ts4}');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res.success, true);

      const rereadC = await commentsPg.query(
        `SELECT to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
                to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt"
         FROM "comment" WHERE "id" = 'c-6d';`
      );
      assert.equal(rereadC.rows[0].createdAt, ts1);
      assert.equal(rereadC.rows[0].updatedAt, ts2);

      const rereadL = await commentsPg.query(
        `SELECT to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
         FROM "comment_like" WHERE "id" = 'l-6d';`
      );
      assert.equal(rereadL.rows[0].createdAt, ts2);

      const rereadR = await commentsPg.query(
        `SELECT to_char("resolvedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "resolvedAt",
                to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
         FROM "comment_report" WHERE "id" = 'r-6d';`
      );
      assert.equal(rereadR.rows[0].resolvedAt, ts3);
      assert.equal(rereadR.rows[0].createdAt, ts2);

      const rereadT = await commentsPg.query(
        `SELECT to_char("expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt",
                to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt"
         FROM "comment_typing" WHERE "userId" = 'u4';`
      );
      assert.equal(rereadT.rows[0].expiresAt, ts5);
      assert.equal(rereadT.rows[0].updatedAt, ts4);

      // Segunda execução valida equivalência exata após releitura
      const res2 = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res2.success, true);
      assert.deepEqual(res2.stats.transferred, { comments: 0, likes: 0, reports: 0, typing: 0 });
      assert.deepEqual(res2.stats.existing, { comments: 1, likes: 1, reports: 1, typing: 1 });

      // Driver/pool devolvendo Date na leitura do CORE deve abortar antes de escrever
      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const dateInjectFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                const r = await client.query(text, params);
                if (role === "core" && typeof text === "string" && text.includes('FROM "comment";')) {
                  return {
                    ...r,
                    rows: r.rows.map((row) => ({ ...row, createdAt: new Date("2026-05-01T10:20:30.987Z") })),
                  };
                }
                return r;
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const freshCommentsPg = new PGlite();
      try {
        await initFullCommentsSchema(freshCommentsPg, { withForeignKeys: true });
        await enableCommentsMaintenanceGuard(freshCommentsPg);
        const fBase = createMockPoolFactory(corePg, freshCommentsPg);
        const fDateInject = (url, role) => (role === "core" ? dateInjectFactory(url, role) : fBase(url, role));

        await assert.rejects(
          runCommentsDataMigration({
            ...TX_BASE_PARAMS,
            dryRun: false,
            poolFactory: fDateInject,
            fetchImpl: createTwoProjectMockFetch(),
          }),
          (err) => err instanceof CommentsMigrationError && err.message.includes("Date")
        );
        const destCount = await freshCommentsPg.query(`SELECT count(*)::int AS count FROM "comment";`);
        assert.equal(destCount.rows[0].count, 0);
      } finally {
        await freshCommentsPg.close();
      }
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 55: Valores nulos, inválidos e ambíguos em timestamps
  it("55. Aceita resolvedAt nulo e aborta antes de escrever em timestamps inválidos, nulos obrigatórios ou ambíguos", async () => {
    assert.equal(normalizeTimestampUtcIso(null, "comment_report.resolvedAt", { allowNull: true }), null);
    assert.throws(
      () => normalizeTimestampUtcIso(null, "comment.createdAt", { allowNull: false }),
      CommentsMigrationError
    );
    assert.throws(
      () => normalizeTimestampUtcIso("2026-05-01 12:00:00.123456", "comment.createdAt", { naivePolicy: "reject" }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("sem fuso horário")
    );
    assert.throws(
      () => normalizeTimestampUtcIso("2026-02-30T10:00:00Z", "comment.createdAt"),
      CommentsMigrationError
    );
    assert.throws(
      () => normalizeTimestampUtcIso("2026-05-01T10:00:00.1234567Z", "comment.createdAt"),
      (err) => err instanceof CommentsMigrationError && err.message.includes("sub-microssegundo")
    );

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-null-ok', 'u1', 'a1', 'e1', 'com report pendente', '2026-05-02T00:00:00.111222Z', '2026-05-02T00:00:00.111222Z');
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt") VALUES
        ('r-null-ok', 'c-null-ok', 'u2', 'spam', 'pending', NULL, NULL, '2026-05-02T00:00:01.333444Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res.success, true);
      const destRep = await commentsPg.query(`SELECT "resolvedAt" FROM "comment_report" WHERE "id" = 'r-null-ok';`);
      assert.equal(destRep.rows[0].resolvedAt, null);

      // Reexecução com resolvedAt NULL permanece equivalente
      const res2 = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res2.success, true);
      assert.equal(res2.stats.existing.reports, 1);

      // Timestamp obrigatório ausente (null) vindo do CORE aborta antes de escrever no destino
      const cleanCommentsPg = new PGlite();
      try {
        await initFullCommentsSchema(cleanCommentsPg, { withForeignKeys: true });
        await enableCommentsMaintenanceGuard(cleanCommentsPg);
        const baseFactory = createMockPoolFactory(corePg, cleanCommentsPg);
        const nullCoreFactory = (url, role) => {
          const pool = baseFactory(url, role);
          return {
            connect: async () => {
              const client = await pool.connect();
              return {
                query: async (text, params) => {
                  const r = await client.query(text, params);
                  if (role === "core" && typeof text === "string" && text.includes('FROM "comment";')) {
                    return { ...r, rows: r.rows.map((row) => ({ ...row, createdAt: null })) };
                  }
                  return r;
                },
                release: () => client.release(),
              };
            },
            end: () => pool.end(),
          };
        };

        await assert.rejects(
          runCommentsDataMigration({
            ...TX_BASE_PARAMS,
            dryRun: false,
            poolFactory: nullCoreFactory,
            fetchImpl: createTwoProjectMockFetch(),
          }),
          (err) => err instanceof CommentsMigrationError && err.message.includes("Timestamp obrigatório ausente")
        );
        const destCount = await cleanCommentsPg.query(`SELECT count(*)::int AS count FROM "comment";`);
        assert.equal(destCount.rows[0].count, 0);
      } finally {
        await cleanCommentsPg.close();
      }
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 56: Fusos horários divergentes produzem interpretação determinística em UTC
  it("56. Fusos horários divergentes entre runner, CORE e COMMENTS preservam instante UTC idêntico", async () => {
    const instantSp = "2026-03-01 22:30:00.654321-03:00";
    const instantTokyo = "2026-03-02 10:30:00.654321+09:00";
    const expectedUtc = "2026-03-02T01:30:00.654321Z";

    assert.equal(normalizeTimestampUtcIso(instantSp, "sp"), expectedUtc);
    assert.equal(normalizeTimestampUtcIso(instantTokyo, "tokyo"), expectedUtc);

    const prevTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`SET TIME ZONE 'America/Sao_Paulo';`);
      await commentsPg.exec(`SET TIME ZONE 'Asia/Tokyo';`);

      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-tz', 'u1', 'a1', 'e1', 'fuso divergente', '${instantSp}', '${instantSp}');
      `);
      // Destino já tem o mesmo instante gravado em +09:00; idempotência deve reconhecer equivalência exata!
      await commentsPg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-tz', 'u1', 'a1', 'e1', 'fuso divergente', '${instantTokyo}', '${instantTokyo}');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res.success, true);
      assert.equal(res.stats.existing.comments, 1);
      assert.equal(res.stats.transferred.comments, 0);

      // Inserção nova sob sessões com fuso distinto (-03:00 vs +09:00 e TZ=-08:00) grava instante UTC exato
      const commentsPgFresh = new PGlite();
      try {
        await commentsPgFresh.exec(`SET TIME ZONE 'Asia/Tokyo';`);
        await initFullCommentsSchema(commentsPgFresh, { withForeignKeys: true });
        await enableCommentsMaintenanceGuard(commentsPgFresh);

        const resFresh = await runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPgFresh),
          fetchImpl: createTwoProjectMockFetch(),
        });
        assert.equal(resFresh.success, true);
        assert.equal(resFresh.stats.transferred.comments, 1);

        const checkUtc = await commentsPgFresh.query(
          `SELECT to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "utc" FROM "comment" WHERE "id" = 'c-tz';`
        );
        assert.equal(checkUtc.rows[0].utc, expectedUtc);
      } finally {
        await commentsPgFresh.close();
      }
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 57: CORE com 'timestamp without time zone' convertido segundo política UTC explícita para 'timestamptz' no COMMENTS
  it("57. Converte timestamp without time zone do CORE segundo política UTC determinística para timestamptz no COMMENTS", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await corePg.exec(`
        SET TIME ZONE 'America/Sao_Paulo';
        CREATE TABLE "comment" (
          "id" text PRIMARY KEY,
          "userId" text NOT NULL,
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "content" text NOT NULL,
          "parentId" text,
          "isSpoiler" boolean NOT NULL DEFAULT false,
          "imageUrl" text,
          "createdAt" timestamp NOT NULL,
          "updatedAt" timestamp NOT NULL
        );
        CREATE TABLE "comment_like" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "type" text NOT NULL DEFAULT 'like',
          "createdAt" timestamp NOT NULL
        );
        CREATE TABLE "comment_report" (
          "id" text PRIMARY KEY,
          "commentId" text NOT NULL,
          "userId" text NOT NULL,
          "reason" text NOT NULL,
          "status" text NOT NULL DEFAULT 'pending',
          "resolvedAt" timestamp,
          "resolvedBy" text,
          "createdAt" timestamp NOT NULL
        );
        CREATE TABLE "comment_typing" (
          "animeId" text NOT NULL,
          "episodeId" text NOT NULL,
          "userId" text NOT NULL,
          "expiresAt" timestamp NOT NULL,
          "updatedAt" timestamp NOT NULL,
          PRIMARY KEY ("animeId", "episodeId", "userId")
        );
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt") VALUES
        ('c-naive', 'u1', 'a1', 'e1', 'sem fuso no core', '2026-04-10 15:20:30.456789', '2026-04-10 15:20:31.654321');
      `);
      await commentsPg.exec(`SET TIME ZONE 'Asia/Tokyo';`);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const res1 = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res1.success, true);
      assert.equal(res1.stats.transferred.comments, 1);

      const stored = await commentsPg.query(
        `SELECT to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
                to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt"
         FROM "comment" WHERE "id" = 'c-naive';`
      );
      assert.equal(stored.rows[0].createdAt, "2026-04-10T15:20:30.456789Z");
      assert.equal(stored.rows[0].updatedAt, "2026-04-10T15:20:31.654321Z");

      // Reexecução confirma equivalência após inserção e releitura
      const res2 = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res2.success, true);
      assert.equal(res2.stats.existing.comments, 1);
      assert.equal(res2.stats.transferred.comments, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 58: Congelamento real de escritas no CORE (rejeita escritas concorrentes e não confia apenas em admin_settings)
  it("58. Exige congelamento comprovável de escritas no CORE e rejeita escrita concorrente mesmo com maintenance_mode", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });

      // Mesmo com admin_settings.maintenance_mode = true, sem congelamento efetivo no banco a migração DEVE abortar
      await corePg.exec(`
        CREATE TABLE "admin_settings" ("key" text PRIMARY KEY, "maintenance_mode" boolean NOT NULL DEFAULT false);
        INSERT INTO "admin_settings" ("key", "maintenance_mode") VALUES ('global', true);
      `);
      await enableCommentsMaintenanceGuard(commentsPg);

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE CORTE (CORE)")
      );

      // Com congelamento ativo no CORE, qualquer escrita concorrente nas 4 tabelas é rejeitada pelo PostgreSQL
      await enableCoreWriteFreeze(corePg);
      await assert.rejects(
        corePg.exec(
          `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES ('late-c', 'u9', 'a1', 'e1', 'escrita concorrente');`
        ),
        /CORE write freeze active/
      );
      await assert.rejects(
        corePg.exec(
          `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt") VALUES ('a1', 'e1', 'u9', now());`
        ),
        /CORE write freeze active/
      );

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: createMockPoolFactory(corePg, commentsPg),
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res.success, true);
      assert.equal(res.protections.coreWriteFreeze, "freeze_triggers");
      assert.equal(res.stats.core.comments, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 59: Proteção contra concorrência no destino COMMENTS (rejeita escrita concorrente normal e exige trigger + LOCK EXCLUSIVE)
  it("59. Rejeita ausência de proteção no destino COMMENTS e bloqueia escritores concorrentes durante a janela", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    const commentsQueries = [];

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-guard-1', 'u1', 'a1', 'e1', 'origem');
      `);
      await enableCoreWriteFreeze(corePg);

      // Sem gatilhos de manutenção no destino COMMENTS, deve abortar ANTES de qualquer inserção
      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: createMockPoolFactory(corePg, commentsPg),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE CONCORRÊNCIA (COMMENTS)")
      );
      const countAfterMissingGuard = await commentsPg.query(`SELECT count(*)::int AS count FROM "comment";`);
      assert.equal(countAfterMissingGuard.rows[0].count, 0);

      // Com proteção de manutenção instalada no COMMENTS:
      await enableCommentsMaintenanceGuard(commentsPg);

      // Escritor normal concorrente (sem hikari.comments_migration_lock) é bloqueado em todas as operações
      await assert.rejects(
        commentsPg.exec(
          `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES ('writer-intruder', 'u9', 'a1', 'e1', 'invasor');`
        ),
        /COMMENTS maintenance guard active/
      );

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const spyFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments") commentsQueries.push(text);
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      const res = await runCommentsDataMigration({
        ...TX_BASE_PARAMS,
        dryRun: false,
        poolFactory: spyFactory,
        fetchImpl: createTwoProjectMockFetch(),
      });
      assert.equal(res.success, true);
      assert.equal(res.protections.commentsConcurrencyProtection, "maintenance_guard_triggers_and_exclusive_lock");
      assert.equal(
        commentsQueries.some((q) => q.includes('LOCK TABLE "comment", "comment_like", "comment_report", "comment_typing" IN EXCLUSIVE MODE')),
        true
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 60: Falha de proteção no meio da migração (antes do COMMIT) provoca ROLLBACK integral
  it("60. Perda ou falha da proteção de corte/manutenção antes do COMMIT provoca ROLLBACK integral", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    let commitCalled = false;

    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-midfail-1', 'u1', 'a1', 'e1', 'nao pode commitar');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      // Simula perda da proteção no COMMENTS (ou no CORE) imediatamente na revalidação pré-COMMIT
      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      let commentsTriggerChecks = 0;
      const midDropFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments") {
                  if (text === "COMMIT") commitCalled = true;
                  if (typeof text === "string" && text.includes("FROM pg_trigger")) {
                    commentsTriggerChecks += 1;
                    if (commentsTriggerChecks === 2) {
                      return { rows: [] };
                    }
                  }
                }
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: midDropFactory,
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE CONCORRÊNCIA (COMMENTS)")
      );

      assert.equal(commitCalled, false);
      const destCount = await commentsPg.query(`SELECT count(*)::int AS count FROM "comment";`);
      assert.equal(destCount.rows[0].count, 0);
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 61: Identidade efetiva do banco (current_database() vs nome da URL de conexão)
  it("61. Divergência entre current_database() e connection string bloqueia em CORE e COMMENTS", async () => {
    const mockWrongDbClient = { query: async () => ({ rows: [{ db_name: "outro_banco" }] }) };
    await assert.rejects(
      inspectDatabaseIdentity(mockWrongDbClient, "core_db", "CORE"),
      (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE IDENTIDADE (CORE)")
    );
    const okIdentity = await inspectDatabaseIdentity(
      { query: async () => ({ rows: [{ db_name: "Core_DB" }] }) },
      "core_db",
      "CORE"
    );
    assert.equal(okIdentity.dbName, "core_db");

    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const mismatchFactory = (wrongRole, reportedDb) => (_url, role) => {
        const pg = role === "core" ? corePg : commentsPg;
        return {
          connect: async () => ({
            query: async (text, params = []) => {
              if (typeof text === "string" && text.includes("current_database()")) {
                return { rows: [{ db_name: role === wrongRole ? reportedDb : `${role}_db` }] };
              }
              if (params && params.length > 0) return pg.query(text, params);
              return pg.query(text);
            },
            release: () => {},
          }),
          end: async () => {},
        };
      };

      // Divergência no CORE aborta mesmo em dryRun: true
      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: true,
          poolFactory: mismatchFactory("core", "comments_db"),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE IDENTIDADE (CORE)")
      );

      // Divergência no COMMENTS aborta em dryRun: false antes de qualquer leitura de dados ou escrita
      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: mismatchFactory("comments", "core_db"),
          fetchImpl: createTwoProjectMockFetch(),
        }),
        (err) => err instanceof CommentsMigrationError && err.message.includes("BLOQUEIO DE IDENTIDADE (COMMENTS)")
      );
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });

  // Teste 62: Paginação Neon com 100 projetos e cursor ausente/vazio aborta por paginação incompleta
  it("62. Paginação Neon com 100 projetos e cursor ausente aborta; página final parcial conclui", async () => {
    const orgId = "org-neon-page100";
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: `proj-full-${i + 1}` }));

    const missingCursorOn100Fetch = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ projects: fullPage, pagination: null }),
        };
      }
      return { ok: false, status: 404 };
    };

    await assert.rejects(
      resolveNeonEndpointIdentity("ep-target-100", "neon_test_key", missingCursorOn100Fetch, { orgId }),
      (err) => err instanceof CommentsMigrationError && err.message.includes("Paginação incompleta ou ambígua")
    );

    // Página 1 com 100 projetos + cursor válido, seguida de página 2 com 2 projetos sem cursor -> sucesso
    const validMultiPageFetch = async (rawUrl) => {
      const urlObj = new URL(rawUrl);
      if (urlObj.pathname === "/api/v2/projects") {
        if (!urlObj.searchParams.get("cursor")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ projects: fullPage, pagination: { cursor: "page-2-tok" } }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projects: [{ id: "proj-page2-a" }, { id: "proj-page2-b" }],
            pagination: null,
          }),
        };
      }
      if (urlObj.pathname === "/api/v2/projects/proj-page2-b/endpoints") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            endpoints: [{ id: "ep-target-100", project_id: "proj-page2-b", branch_id: "br-100" }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ endpoints: [] }) };
    };

    const found = await resolveNeonEndpointIdentity("ep-target-100", "neon_test_key", validMultiPageFetch, { orgId });
    assert.deepEqual(found, {
      endpointId: "ep-target-100",
      projectId: "proj-page2-b",
      branchId: "br-100",
    });
  });

  // Teste 63: Rollback total quando ocorre erro de escrita na última tabela após inserções anteriores
  it("63. Erro de escrita na última tabela reverte inserções anteriores via ROLLBACK integral", async () => {
    const corePg = new PGlite();
    const commentsPg = new PGlite();
    try {
      await initFullCommentsSchema(corePg);
      await initFullCommentsSchema(commentsPg, { withForeignKeys: true });
      await corePg.exec(`
        INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content") VALUES
        ('c-rb-1', 'u1', 'a1', 'e1', 'deve reverter');
        INSERT INTO "comment_like" ("id", "commentId", "userId", "type") VALUES
        ('l-rb-1', 'c-rb-1', 'u2', 'like');
        INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status") VALUES
        ('r-rb-1', 'c-rb-1', 'u3', 'spam', 'pending');
        INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt") VALUES
        ('a1', 'e1', 'u4', '2026-05-05T00:00:00.000001Z', '2026-05-05T00:00:00.000001Z');
      `);
      await enableCoreWriteFreeze(corePg);
      await enableCommentsMaintenanceGuard(commentsPg);

      const baseFactory = createMockPoolFactory(corePg, commentsPg);
      const failOnTypingInsertFactory = (url, role) => {
        const pool = baseFactory(url, role);
        return {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (text, params) => {
                if (role === "comments" && typeof text === "string" && text.includes('INSERT INTO "comment_typing"')) {
                  throw new Error("falha simulada ao inserir comment_typing");
                }
                return client.query(text, params);
              },
              release: () => client.release(),
            };
          },
          end: () => pool.end(),
        };
      };

      await assert.rejects(
        runCommentsDataMigration({
          ...TX_BASE_PARAMS,
          dryRun: false,
          poolFactory: failOnTypingInsertFactory,
          fetchImpl: createTwoProjectMockFetch(),
        }),
        /falha simulada ao inserir comment_typing/
      );

      for (const tbl of ["comment", "comment_like", "comment_report", "comment_typing"]) {
        const cRes = await commentsPg.query(`SELECT count(*)::int AS count FROM "${tbl}";`);
        assert.equal(cRes.rows[0].count, 0, `Tabela ${tbl} deve ficar vazia após ROLLBACK`);
      }
    } finally {
      await corePg.close();
      await commentsPg.close();
    }
  });
});
