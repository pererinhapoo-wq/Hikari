import assert from "node:assert/strict";
import { test } from "node:test";
import type { Sql } from "@/lib/db";
import {
  executeListAdminFeedbacks,
  executeSubmitFeedback,
  executeUpdateFeedbackStatus,
  type SubmitFeedbackInput,
} from "@/lib/feedback.functions";

function createSqlMock(
  handler: (query: string, values: unknown[]) => Promise<unknown[]> | unknown[],
): { sql: Sql; calls: Array<{ query: string; values: unknown[] }> } {
  const calls: Array<{ query: string; values: unknown[] }> = [];
  const run = async <T>(query: string, values: unknown[] = []): Promise<T[]> => {
    calls.push({ query, values });
    return (await handler(query, values)) as T[];
  };
  const sql = (async <T>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    return run<T>(strings.reduce((text, part, index) =>
      text + (index ? `$${index}` : "") + part, ""), values);
  }) as Sql;
  sql.query = <T>(query: string, values: unknown[] = []) => run<T>(query, values);
  return { sql, calls };
}

const input: SubmitFeedbackInput = {
  category: "suggestion",
  title: "Melhorar a busca",
  description: "Seria útil melhorar os filtros da busca.",
};

test("submit feedback checks the hourly limit and inserts only in Admin", async () => {
  const admin = createSqlMock((query) => {
    if (query.includes("count(*)")) return [{ cnt: 2 }];
    if (query.includes("insert into")) return [{ id: 42 }];
    throw new Error(`Unexpected Admin query: ${query}`);
  });

  const result = await executeSubmitFeedback(admin.sql, input, "user-123");

  assert.deepEqual(result, { success: true, id: 42 });
  assert.equal(admin.calls.length, 2);
  assert.match(admin.calls[0].query, /from "feedback"/);
  assert.match(admin.calls[1].query, /insert into "feedback"/);
  assert.equal(admin.calls[0].values[0], "user-123");
  assert.equal(admin.calls[1].values[0], "user-123");
});

test("submit feedback fails when Admin does not return the inserted id", async () => {
  const admin = createSqlMock(() => []);

  await assert.rejects(
    executeSubmitFeedback(admin.sql, input, null),
    /Não foi possível confirmar a gravação do feedback no Hikari Admin/,
  );
  assert.equal(admin.calls.length, 1);
  assert.match(admin.calls[0].query, /returning "id"/);
});

test("submit feedback rejects the sixth hourly submission before inserting", async () => {
  const admin = createSqlMock(() => [{ cnt: 5 }]);

  await assert.rejects(
    executeSubmitFeedback(admin.sql, input, "user-123"),
    /limite de envios recentes/,
  );
  assert.equal(admin.calls.length, 1);
  assert.match(admin.calls[0].query, /count\(\*\)/);
});

test("admin feedback list reads records from Admin and resolves identities in CORE 2", async () => {
  const admin = createSqlMock(() => [{
    id: 7,
    userId: "user-123",
    category: "bug",
    title: "Erro no player",
    description: "A reprodução falhou.",
    animeName: null,
    episodeNumber: null,
    referenceLink: null,
    pageUrl: null,
    status: "pending",
    createdAt: "2026-12-23T12:00:00.000Z",
    updatedAt: "2026-12-23T12:00:00.000Z",
  }]);
  const core2 = createSqlMock((query, values) => {
    assert.match(query, /from "user"/);
    assert.deepEqual(values, [["user-123"]]);
    return [{ id: "user-123", name: "Hikari User", email: "user@example.com" }];
  });

  const rows = await executeListAdminFeedbacks(admin.sql, core2.sql, {
    limit: 50,
    offset: 0,
  });

  assert.equal(admin.calls.length, 1);
  assert.doesNotMatch(admin.calls[0].query, /join\s+"user"/i);
  assert.equal(core2.calls.length, 1);
  assert.equal(rows[0].userName, "Hikari User");
  assert.equal(rows[0].userEmail, "user@example.com");
  assert.equal(rows[0].id, 7);
});


test("admin feedback list remains available when the CORE 2 identity query fails", async () => {
  const admin = createSqlMock(() => [{
    id: 8,
    userId: "user-456",
    category: "suggestion",
    title: "Melhorar filtros",
    description: "Os filtros poderiam ser mais claros.",
    animeName: null,
    episodeNumber: null,
    referenceLink: null,
    pageUrl: null,
    status: "pending",
    createdAt: "2026-12-23T12:00:00.000Z",
    updatedAt: "2026-12-23T12:00:00.000Z",
  }]);
  const core2 = createSqlMock(() => {
    throw new Error("CORE 2 unavailable");
  });

  const rows = await executeListAdminFeedbacks(admin.sql, core2.sql, {
    limit: 50,
    offset: 0,
  });

  assert.equal(admin.calls.length, 1);
  assert.equal(core2.calls.length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 8);
  assert.equal(rows[0].userId, "user-456");
  assert.equal(rows[0].userName, null);
  assert.equal(rows[0].userEmail, null);
});

test("admin feedback list remains available when the CORE 2 client cannot be created", async () => {
  const admin = createSqlMock(() => [{
    id: 9,
    userId: "user-789",
    category: "bug",
    title: "Erro no formulário",
    description: "O formulário apresentou um erro.",
    animeName: null,
    episodeNumber: null,
    referenceLink: null,
    pageUrl: null,
    status: "pending",
    createdAt: "2026-12-23T12:00:00.000Z",
    updatedAt: "2026-12-23T12:00:00.000Z",
  }]);

  const rows = await executeListAdminFeedbacks(admin.sql, null, {
    limit: 50,
    offset: 0,
  });

  assert.equal(admin.calls.length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 9);
  assert.equal(rows[0].userName, null);
  assert.equal(rows[0].userEmail, null);
});

test("feedback status updates only in Admin", async () => {
  const admin = createSqlMock(() => []);

  const result = await executeUpdateFeedbackStatus(admin.sql, {
    id: 7,
    status: "resolved",
  });

  assert.deepEqual(result, { success: true });
  assert.equal(admin.calls.length, 1);
  assert.match(admin.calls[0].query, /update "feedback"/);
  assert.deepEqual(admin.calls[0].values, ["resolved", 7]);
});
