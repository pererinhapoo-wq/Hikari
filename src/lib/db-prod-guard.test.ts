import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  DatabaseConfigurationError,
  dbSource,
  ensureDbReady,
  getPglite,
  getSql,
  isNeonProductionEnvironment,
  readDatabaseUrl,
  resolveDbBackend,
  withTransaction,
} from "@/lib/db";

async function withTempEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

describe("Proteção Neon vs PGLite em produção (src/lib/db.ts)", () => {
  it("1. Produção (NODE_ENV=production ou VERCEL_ENV=production) sem DATABASE_URL falha explicitamente sem fallback PGLite", async () => {
    const prodEnvs: Array<Record<string, string | undefined>> = [
      { NODE_ENV: "production", VERCEL_ENV: undefined, DATABASE_URL: undefined },
      { NODE_ENV: "production", VERCEL_ENV: undefined, DATABASE_URL: "   " },
      { NODE_ENV: "development", VERCEL_ENV: "production", DATABASE_URL: undefined },
      { NODE_ENV: undefined, VERCEL_ENV: "production", DATABASE_URL: "" },
    ];

    for (const envCase of prodEnvs) {
      await withTempEnv(envCase, async () => {
        assert.equal(isNeonProductionEnvironment(), true);
        assert.equal(readDatabaseUrl(), undefined);
        assert.throws(
          () => resolveDbBackend(),
          (err: unknown) => err instanceof DatabaseConfigurationError,
        );
        await assert.rejects(
          () => getSql(),
          (err: unknown) => err instanceof DatabaseConfigurationError,
        );
        await assert.rejects(
          () => ensureDbReady(),
          (err: unknown) => err instanceof DatabaseConfigurationError,
        );
        await assert.rejects(
          () => getPglite(),
          (err: unknown) => err instanceof DatabaseConfigurationError,
        );
        await assert.rejects(
          () => withTransaction(async () => "never"),
          (err: unknown) => err instanceof DatabaseConfigurationError,
        );
      });
    }
  });

  it("1b. Processo isolado falha no boot do módulo db.ts em produção sem DATABASE_URL (inclusive via auth/server)", () => {
    const runIsolated = (extraEnv: Record<string, string | undefined>) => {
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      delete cleanEnv.DATABASE_URL;
      delete cleanEnv.NODE_ENV;
      delete cleanEnv.VERCEL_ENV;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete cleanEnv[k];
        else cleanEnv[k] = v;
      }
      return spawnSync(
        process.execPath,
        ["--import", "tsx", "-e", 'import("./src/lib/db.ts");'],
        {
          cwd: process.cwd(),
          env: cleanEnv,
          encoding: "utf8",
        },
      );
    };

    for (const envCase of [
      { NODE_ENV: "production" },
      { VERCEL_ENV: "production" },
      { NODE_ENV: "production", VERCEL_ENV: "production", DATABASE_URL: "  " },
    ]) {
      const res = runIsolated(envCase);
      assert.notEqual(
        res.status,
        0,
        `Importação de db.ts deveria falhar em produção sem DATABASE_URL (${JSON.stringify(envCase)})`,
      );
      assert.match(
        `${res.stderr}\n${res.stdout}`,
        /DatabaseConfigurationError|DATABASE_URL não está configurada em ambiente de produção/,
      );
    }
  });

  it("2. Produção com DATABASE_URL seleciona Neon sem depender de conexão real", async () => {
    const fakeNeonUrl =
      "postgres://user:redacted-test@ep-example-pooler.us-east-2.aws.neon.tech/hikari?sslmode=require";

    for (const envCase of [
      { NODE_ENV: "production", VERCEL_ENV: undefined, DATABASE_URL: fakeNeonUrl },
      { NODE_ENV: "development", VERCEL_ENV: "production", DATABASE_URL: fakeNeonUrl },
    ]) {
      await withTempEnv(envCase, async () => {
        const resolved = resolveDbBackend();
        assert.equal(resolved.source, "neon");
        assert.equal(resolved.isProduction, true);
        assert.equal(resolved.databaseUrl, fakeNeonUrl);

        await assert.rejects(
          () => getPglite(),
          /only available on the PGLite fallback/,
        );
      });
    }
  });

  it("3. Desenvolvimento e testes sem DATABASE_URL preservam comportamento PGLite (ter NODE_ENV definido não basta para exigir Neon)", async () => {
    for (const envCase of [
      { NODE_ENV: "development", VERCEL_ENV: undefined, DATABASE_URL: undefined },
      { NODE_ENV: "test", VERCEL_ENV: undefined, DATABASE_URL: undefined },
      { NODE_ENV: undefined, VERCEL_ENV: undefined, DATABASE_URL: undefined },
    ]) {
      await withTempEnv(envCase, async () => {
        assert.equal(isNeonProductionEnvironment(), false);
        const resolved = resolveDbBackend();
        assert.equal(resolved.source, "pglite");
        assert.equal(resolved.isProduction, false);
      });
    }

    // No ambiente atual de teste (sem DATABASE_URL e fora de produção), PGLite funciona normalmente
    assert.equal(dbSource, "pglite");
    await ensureDbReady();
    const sql = await getSql();
    const rows = await sql.query<{ ok: number }>("SELECT 1 AS ok");
    assert.equal(rows[0]?.ok, 1);
  });
});
