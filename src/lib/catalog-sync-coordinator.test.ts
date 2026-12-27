import assert from "node:assert/strict";
import test from "node:test";
import {
  runCatalogSyncCycle,
  type CatalogSyncCursor,
} from "./catalog-sync-coordinator.server";

interface HarnessOptions {
  hasMore?: boolean;
  failWrite?: boolean;
  failSave?: boolean;
  failLoad?: boolean;
  lockBusy?: boolean;
  nonAdvancingCursor?: boolean;
  oversizedPage?: boolean;
  missingCursor?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  const calls = {
    fetch: 0,
    prepare: 0,
    writes: 0,
    saves: 0,
    loads: 0,
    locks: 0,
    releases: 0,
  };
  const events: string[] = [];
  const cursorsSeen: Array<CatalogSyncCursor | null> = [];
  const initial: CatalogSyncCursor = {
    updatedAt: "2026-12-01T00:00:00.000Z",
    id: "10",
  };
  const next: CatalogSyncCursor = {
    updatedAt: "2026-12-02T00:00:00.000Z",
    id: "11",
  };
  const later: CatalogSyncCursor = {
    updatedAt: "2026-12-03T00:00:00.000Z",
    id: "12",
  };

  const adapter = {
    source: "kitsu" as const,
    entity: "anime",
    async fetchPage(cursor: CatalogSyncCursor | null, limit: number) {
      calls.fetch += 1;
      events.push("fetch");
      cursorsSeen.push(cursor);
      const pageCursor = options.nonAdvancingCursor
        ? initial
        : calls.fetch === 1
          ? next
          : later;
      const items = options.oversizedPage
        ? Array.from({ length: limit + 1 }, (_, index) => ({ id: String(index + 1) }))
        : options.missingCursor
          ? [{ id: String(calls.fetch) }]
          : [{ id: String(10 + calls.fetch) }];

      return {
        items,
        nextCursor: options.missingCursor ? null : pageCursor,
        hasMore: options.hasMore ?? false,
      };
    },
    async prepare(items: Array<{ id: string }>) {
      calls.prepare += 1;
      events.push("prepare");
      return {
        records: items.map((item) => item.id),
        inserted: items.length,
        updated: 0,
        skipped: 0,
      };
    },
  };

  const checkpoints = {
    async load() {
      calls.loads += 1;
      events.push("checkpoint:load");
      if (options.failLoad) throw new Error("checkpoint load failed");
      return initial;
    },
    async save() {
      calls.saves += 1;
      events.push("checkpoint:save");
      if (options.failSave) throw new Error("checkpoint failed");
    },
  };

  const writer = {
    async applyBatch() {
      calls.writes += 1;
      events.push("writer");
      if (options.failWrite) throw new Error("write failed");
    },
  };

  const lock = {
    async acquire() {
      calls.locks += 1;
      events.push("lock:acquire");
      if (options.lockBusy) return null;
      return async () => {
        calls.releases += 1;
        events.push("lock:release");
      };
    },
  };

  return {
    calls,
    events,
    cursorsSeen,
    adapter,
    checkpoints,
    writer,
    lock,
    initial,
    next,
    later,
  };
}

test("DRY-RUN padrão planeja sem escrever, salvar checkpoint ou adquirir lock", async () => {
  const h = createHarness();
  const report = await runCatalogSyncCycle(h);

  assert.equal(report.mode, "dry-run");
  assert.equal(report.received, 1);
  assert.equal(report.planned, 1);
  assert.equal(report.writesExecuted, 0);
  assert.equal(report.checkpointAdvanced, false);
  assert.deepEqual(report.checkpointAfter, h.initial);
  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
  assert.equal(h.calls.locks, 0);
});

test("execução real exige confirmação antes de adquirir lock ou ler checkpoint", async () => {
  const h = createHarness();

  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute" }),
    /confirm=true/,
  );

  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
  assert.equal(h.calls.loads, 0);
  assert.equal(h.calls.locks, 0);
});

test("execução real adquire lock antes de ler checkpoint e grava antes de salvar", async () => {
  const h = createHarness();
  const report = await runCatalogSyncCycle({
    ...h,
    mode: "execute",
    confirm: true,
  });

  assert.equal(report.writesExecuted, 1);
  assert.equal(report.checkpointAdvanced, true);
  assert.deepEqual(report.checkpointAfter, h.next);
  assert.deepEqual(h.events, [
    "lock:acquire",
    "checkpoint:load",
    "fetch",
    "prepare",
    "writer",
    "checkpoint:save",
    "lock:release",
  ]);
  assert.equal(h.calls.locks, 1);
  assert.equal(h.calls.releases, 1);
});

test("lock ocupado aborta antes de ler checkpoint ou buscar página", async () => {
  const h = createHarness({ lockBusy: true });

  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute", confirm: true }),
    /já está em execução/,
  );

  assert.equal(h.calls.loads, 0);
  assert.equal(h.calls.fetch, 0);
  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
});

test("falha ao carregar checkpoint libera lock sem buscar página", async () => {
  const h = createHarness({ failLoad: true });

  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute", confirm: true }),
    /checkpoint load failed/,
  );

  assert.equal(h.calls.fetch, 0);
  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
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

test("falha ao salvar checkpoint libera lock e permite repetição idempotente", async () => {
  const h = createHarness({ failSave: true });

  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute", confirm: true }),
    /checkpoint failed/,
  );

  assert.equal(h.calls.writes, 1);
  assert.equal(h.calls.saves, 1);
  assert.equal(h.calls.releases, 1);
});

test("limita páginas por ciclo e informa que ainda há páginas pendentes", async () => {
  const h = createHarness({ hasMore: true });
  const report = await runCatalogSyncCycle({
    ...h,
    pageSize: 10,
    maxPages: 2,
  });

  assert.equal(report.pagesFetched, 2);
  assert.equal(h.calls.fetch, 2);
  assert.equal(report.hasMore, true);
  assert.equal(report.checkpointAdvanced, false);
  assert.deepEqual(report.checkpointAfter, h.initial);
});

test("cursor sem progresso interrompe antes de preparar ou escrever", async () => {
  const h = createHarness({
    hasMore: true,
    nonAdvancingCursor: true,
  });

  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute", confirm: true }),
    /não avançou o cursor/,
  );

  assert.equal(h.calls.prepare, 0);
  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
  assert.equal(h.calls.releases, 1);
});

test("página com registros sem nextCursor é rejeitada antes da gravação", async () => {
  const h = createHarness({ missingCursor: true });

  await assert.rejects(
    runCatalogSyncCycle({ ...h, mode: "execute", confirm: true }),
    /não avançou o cursor/,
  );

  assert.equal(h.calls.prepare, 0);
  assert.equal(h.calls.writes, 0);
  assert.equal(h.calls.saves, 0);
});

test("página maior que pageSize é rejeitada", async () => {
  const h = createHarness({ oversizedPage: true });

  await assert.rejects(
    runCatalogSyncCycle({ ...h, pageSize: 2 }),
    /excedeu o pageSize/,
  );

  assert.equal(h.calls.prepare, 0);
});

test("valida limites positivos e máximos de pageSize e maxPages", async () => {
  const h = createHarness();

  await assert.rejects(
    runCatalogSyncCycle({ ...h, pageSize: 0 }),
    /pageSize deve ser um inteiro/,
  );
  await assert.rejects(
    runCatalogSyncCycle({ ...h, maxPages: 26 }),
    /maxPages deve ser um inteiro/,
  );

  assert.equal(h.calls.fetch, 0);
});
