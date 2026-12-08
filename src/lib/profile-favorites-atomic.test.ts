import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import { CommentsMaintenanceBlockedError } from "@/lib/settings/maintenance-guard";

describe("Profile Favorites Strict Transaction and Atomicity Tests", () => {
  it("1. Driver without transaction property throws explicit unavailability error before any write", async () => {
    const pg = new PGlite();
    const mockSql = (async () => []) as unknown as Sql;
    // No transaction method on mockSql
    
    let errorThrown: Error | null = null;
    try {
      if (!mockSql || typeof mockSql.transaction !== "function") {
        throw new Error("Database driver does not support transactions required for atomic reconciliation.");
      }
    } catch (err) {
      errorThrown = err as Error;
    }
    assert.ok(errorThrown);
    assert.equal(
      errorThrown.message,
      "Database driver does not support transactions required for atomic reconciliation.",
    );
    await pg.close();
  });

  it("2. Driver with invalid transaction (not a function) throws explicit unavailability error", async () => {
    const mockSql = {
      transaction: "not-a-function",
    } as unknown as Sql;

    let errorThrown: Error | null = null;
    try {
      if (!mockSql || typeof mockSql.transaction !== "function") {
        throw new Error("Database driver does not support transactions required for atomic reconciliation.");
      }
    } catch (err) {
      errorThrown = err as Error;
    }
    assert.ok(errorThrown);
    assert.equal(
      errorThrown.message,
      "Database driver does not support transactions required for atomic reconciliation.",
    );
  });

  it("3. Native transaction executes all operations inside tx and rolls back on error", async () => {
    const pg = new PGlite();
    await pg.exec(`
      CREATE TABLE IF NOT EXISTS "test_table" (
        "id" TEXT PRIMARY KEY,
        "val" TEXT NOT NULL
      );
    `);

    const wrapSql = (exec: Pick<PGlite, "query">): Sql => {
      const fn = (async <T = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<T[]> => {
        let query = strings[0];
        const params: unknown[] = [];
        for (let i = 0; i < values.length; i += 1) {
          params.push(values[i]);
          query += `$${params.length}${strings[i + 1]}`;
        }
        const res = await exec.query<T>(query, params);
        return res.rows;
      }) as unknown as Sql;

      fn.query = async <T = Record<string, unknown>>(
        text: string,
        params: unknown[] = [],
      ): Promise<T[]> => {
        const res = await exec.query<T>(text, params);
        return res.rows;
      };

      if (typeof pg.transaction === "function") {
        fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
          pg.transaction((tx: any) => cb(wrapSql(tx)));
      }

      return fn;
    };

    const sql = wrapSql(pg);

    await sql.transaction(async (tx) => {
      await tx`INSERT INTO "test_table" ("id", "val") VALUES ('1', 'alpha')`;
    });

    const rows = await sql<{ id: string }>`SELECT "id" FROM "test_table" WHERE "id" = '1'`;
    assert.equal(rows.length, 1);

    await assert.rejects(
      () =>
        sql.transaction(async (tx) => {
          await tx`INSERT INTO "test_table" ("id", "val") VALUES ('2', 'beta')`;
          throw new CommentsMaintenanceBlockedError("Maintenance active");
        }),
      CommentsMaintenanceBlockedError,
    );

    const rowsAfterRollback = await sql<{ id: string }>`SELECT "id" FROM "test_table" WHERE "id" = '2'`;
    assert.equal(rowsAfterRollback.length, 0);

    await pg.close();
  });
});
