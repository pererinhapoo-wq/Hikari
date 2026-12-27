import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "@libsql/client/web";
import {
  assertKitsuDryRunInvariants,
  closeReadOnlyClients,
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
    pageSize: 20,
    maxPages: 1,
  });
});

test("runner aceita checkpoint inicial explícito e limites válidos", () => {
  assert.deepEqual(
    parseKitsuDryRunArgs(
      ["--initial-since", "2026-01-01T00:00:00.000Z", "--page-size", "50", "--max-pages", "5"],
      {},
    ),
    {
      help: false,
      initialSinceIso: "2026-01-01T00:00:00.000Z",
      pageSize: 50,
      maxPages: 5,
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
  assert.throws(() => parseKitsuDryRunArgs(["--page-size", "101"], {}), /entre 1 e 100/);
  assert.throws(() => parseKitsuDryRunArgs(["--max-pages", "26"], {}), /entre 1 e 25/);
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
