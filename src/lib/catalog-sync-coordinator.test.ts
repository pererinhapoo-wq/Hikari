import assert from "node:assert/strict";
import test from "node:test";
import {
  runCatalogSyncCycle,
  type CatalogSyncCursor,
} from "./catalog-sync-coordinator.server";

function createHarness(options: { hasMore?: boolean; failWrite?: boolean } = {}) {
  const calls = { fetch: 0, prepare: 0, writes: 0, saves: 0, locks: 0, releases: 0 };
  const initial: CatalogSyncCursor = { updatedAt: "2026-12-01T00:00:00.000Z", id: "10" };
  const next: CatalogSyncCursor = { updatedAt: "2026-12-02T00:00:00.000Z", id: "11" };
  const adapter = {
    source: "kitsu" as const,
    entity: "anime",
    async fetchPage() {
      calls.fetch += 1;
      const pageCursor = calls.fetch === 1
        ? next
        : { updatedAt: "2026-12-03T00:00:00.000Z", id: "12" };
      return { items: [{ id: String(10 + calls.fetch) }], nextCursor: pageCursor, hasMore: options.hasMore ?? false };
    },
    async prepare(items: Array<{ id: string }>) {
      calls.prepare += 1;
      return { records: items.map((item) => item.id), inserted: 1, updated: 0, skipped: 0 };
    },
  };
  const checkpoints = {
    async load() { return initial; },
    async save() { calls.saves += 1; },
  };
  const writer = {
    async applyBatch() {
      calls.writes += 1;
      if (options.failWrite) throw new Error("write failed");
    },
  };
  const lock = {
    async acquire() {
      calls.locks += 1;
      return async () => { calls.releases += 1; };
    },
  };
  return { calls, adapter, checkpoints, writer, lock, initial, next };
}

test("DRY-RUN padrão planeja sem escrever, salvar checkpoint ou adquirir lock", async () => {
  const h = createHarness();
  const report = await runCatalogSyncCycle(h);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.received, 1);
  assert.equal(report.planned, 1);
  assert.equal(report.writesExecuted, 0);
  assert.equal(report.checkpointAdvanced, false);
  assert.equal(report.checkpointAfter, h.initial);
  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
  assert.equal(h.calls.locks, 0);
});

test("execução real exige confirmação explícita", async () => {
  const h = createHarness();
  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute" }),
    /confirm=true/,
  );
  assert.equal(h.calls.writes, 0);
});

test("execução real grava lote antes de avançar checkpoint e libera lock", async () => {
  const h = createHarness();
  const report = await runCatalogSyncCycle({ ...h, mode: "execute", confirm: true });
  assert.equal(report.writesExecuted, 1);
  assert.equal(report.checkpointAdvanced, true);
  assert.deepEqual(report.checkpointAfter, h.next);
  assert.equal(h.calls.writes, 1);
  assert.equal(h.calls.saves, 1);
  assert.equal(h.calls.locks, 1);
  assert.equal(h.calls.releases, 1);
});

test("falha na gravação não avança checkpoint e ainda libera lock", async () => {
  const h = createHarness({ failWrite: true });
  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute", confirm: true }),
    /write failed/,
  );
  assert.equal(h.calls.saves, 0);
  assert.equal(h.calls.releases, 1);
});

test("limita páginas por ciclo para impedir varreduras ilimitadas", async () => {
  const h = createHarness({ hasMore: true });
  const report = await runCatalogSyncCycle({ ...h, pageSize: 10, maxPages: 2 });
  assert.equal(report.pagesFetched, 2);
  assert.equal(h.calls.fetch, 2);
});
