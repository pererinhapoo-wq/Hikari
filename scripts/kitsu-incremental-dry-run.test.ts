import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "@libsql/client/web";
import {
  assertKitsuDryRunInvariants,
  closeReadOnlyClients,
  createReadBudget,
  parseKitsuDryRunArgs,
  runWithReadOnlyClients,
  validateFourDbTursoConfigs,
} from "./kitsu-incremental-dry-run";

const completeConfigs = {
  "hikari-catalog-principal": { configured: true },
  "hikari-entities": { configured: true },
  "hikari-episodes": { configured: true },
  "hikari-public-read": { configured: true },
};

test("runner exige configuração dos quatro bancos autorizados", () => {
  assert.doesNotThrow(() => validateFourDbTursoConfigs(completeConfigs));
  for (const name of Object.keys(completeConfigs)) {
    const configs = { ...completeConfigs, [name]: { configured: false, reason: "missing_token" } };
    assert.throws(
      () => validateFourDbTursoConfigs(configs),
      new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  }
});

test("runner rejeita ausência de configuração sem revelar credenciais", () => {
  assert.throws(
    () => validateFourDbTursoConfigs({ ...completeConfigs, "hikari-episodes": { configured: false, reason: "missing_url" } }),
    /hikari-episodes \(missing_url\)/,
  );
});

test("argumentos padrão mantêm execução limitada", () => {
  assert.deepEqual(parseKitsuDryRunArgs([], {}), {
    help: false,
    initialSinceIso: undefined,
    pageSize: 5,
    maxPages: 1,
    maxKitsuRequests: 2,
    maxDbReads: 24,
  });
});

test("runner aceita checkpoint inicial explícito e limites válidos", () => {
  assert.deepEqual(
    parseKitsuDryRunArgs(
      ["--initial-since", "2026-01-01T00:00:00.000Z", "--page-size", "10", "--max-pages", "1", "--max-kitsu-requests", "1", "--max-db-reads", "12"],
      {},
    ),
    {
      help: false,
      initialSinceIso: "2026-01-01T00:00:00.000Z",
      pageSize: 10,
      maxPages: 1,
      maxKitsuRequests: 1,
      maxDbReads: 12,
    },
  );
});

test("runner aceita marco inicial por variável de ambiente", () => {
  assert.equal(
    parseKitsuDryRunArgs([], { HIKARI_KITSU_INITIAL_SINCE: "2026-01-01T00:00:00Z" }).initialSinceIso,
    "2026-01-01T00:00:00Z",
  );
});

test("runner rejeita timestamp inválido e limites fora da faixa", () => {
  assert.throws(() => parseKitsuDryRunArgs(["--initial-since", "ontem"], {}), /ISO-8601/);
  assert.throws(() => parseKitsuDryRunArgs(["--page-size", "101"], {}), /entre 1 e 20/);
  assert.throws(() => parseKitsuDryRunArgs(["--max-pages", "2"], {}), /entre 1 e 1/);
  assert.throws(() => parseKitsuDryRunArgs(["--max-kitsu-requests", "3"], {}), /entre 1 e 2/);
  assert.throws(() => parseKitsuDryRunArgs(["--max-db-reads", "25"], {}), /entre 1 e 24/);
  assert.throws(() => parseKitsuDryRunArgs(["--page-size", "0"], {}), /inteiro positivo/);
});

test("runner rejeita argumentos desconhecidos", () => {
  assert.throws(() => parseKitsuDryRunArgs(["--execute"], {}), /Argumento não reconhecido/);
});

test("clientes são fechados após sucesso e falha da execução", async () => {
  let closed = 0;
  const fakeClient = {
    close: async () => { closed += 1; },
  } as unknown as Client;
  const clients = {
    catalogPrincipal: fakeClient,
    entities: fakeClient,
  };

  const result = await runWithReadOnlyClients(clients, async () => "ok");
  assert.equal(result, "ok");
  assert.equal(closed, 1, "cliente duplicado deve ser fechado uma única vez");

  await assert.rejects(
    runWithReadOnlyClients(clients, async () => { throw new Error("falha simulada"); }),
    /falha simulada/,
  );
  assert.equal(closed, 2, "finally deve fechar clientes também após falha");
});

test("fechamento direto tolera clientes ausentes", async () => {
  await assert.doesNotReject(() => closeReadOnlyClients({}));
});

test("runner exige confirmação explícita de zero escritas no ciclo e no plano", () => {
  const safeResult = {
    mode: "DRY_RUN",
    writesExecuted: 0,
    checkpointsSaved: 0,
    locksMutated: 0,
    cycleReport: { mode: "dry-run", writesExecuted: 0 },
    plan: { mode: "DRY_RUN", writesExecuted: 0 },
  } as never;
  assert.doesNotThrow(() => assertKitsuDryRunInvariants(safeResult));

  const unsafeResult = {
    ...safeResult,
    cycleReport: { mode: "dry-run", writesExecuted: 1 },
  } as never;
  assert.throws(() => assertKitsuDryRunInvariants(unsafeResult), /zero escritas/);
});


test("limite SQL interrompe antes da sétima leitura de um banco", async () => {
  let calls = 0;
  const fakeClient = {
    execute: async () => {
      calls += 1;
      return { rows: [] };
    },
  } as unknown as Client;
  const budget = createReadBudget(24);
  const guarded = budget.wrap(fakeClient, "hikari-catalog-principal");

  for (let index = 0; index < 6; index += 1) {
    await guarded.execute("SELECT 1");
  }
  await assert.rejects(() => guarded.execute("SELECT 1"), /Limite de leitura atingido/);
  assert.equal(calls, 6, "a consulta excedente não pode chegar ao Turso");
  assert.equal(
    budget.snapshot(0, 2).readsByDatabase["hikari-catalog-principal"],
    6,
  );
});

test("limite SQL global interrompe antes de exceder o total configurado", async () => {
  let calls = 0;
  const fakeClient = {
    execute: async () => {
      calls += 1;
      return { rows: [] };
    },
  } as unknown as Client;
  const budget = createReadBudget(2);
  const catalog = budget.wrap(fakeClient, "hikari-catalog-principal");
  const entities = budget.wrap(fakeClient, "hikari-entities");

  await catalog.execute("SELECT 1");
  await entities.execute("SELECT 1");
  await assert.rejects(() => catalog.execute("SELECT 1"), /Leituras: 2\/2/);
  assert.equal(calls, 2, "a consulta excedente não pode chegar ao Turso");
});
