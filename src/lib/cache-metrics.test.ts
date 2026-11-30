import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  recordCacheEvent,
  recordDbQuery,
  ingestCacheDiagnosticEvent,
  getCacheMetricsSnapshot,
  resetCacheMetricsForTests,
  normalizeCacheDomain,
} from "./cache-metrics";

describe("T7.2 — Cache Metrics & Diagnostics Instrumentation", () => {
  beforeEach(() => {
    resetCacheMetricsForTests();
  });

  it("1. Registra L1 hit e miss corretamente", () => {
    recordCacheEvent("l1_hit");
    recordCacheEvent("l1_hit");
    recordCacheEvent("l1_miss");

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l1Hits, 2);
    assert.equal(snapshot.l1Misses, 1);
  });

  it("2. Registra L2 hit e miss via ingestão de evento", () => {
    ingestCacheDiagnosticEvent({
      domain: "catalog",
      event: "l2_hit",
      key: "catalog:index",
    });
    ingestCacheDiagnosticEvent({
      domain: "hero",
      event: "miss",
      key: "hero:active",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l2Hits, 1);
    assert.equal(snapshot.l2Misses, 1);
  });

  it("3. Registra timeout do Upstash Redis e aciona fallback", () => {
    ingestCacheDiagnosticEvent({
      domain: "calendar",
      event: "miss",
      status: "timeout",
      error: "Timeout após 2500 ms",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l2Timeouts, 1);
    assert.equal(snapshot.fallbacks, 1);
  });

  it("4. Registra fallback para o banco e contadores de consulta", () => {
    recordCacheEvent("fallback");
    recordDbQuery("home", "neon", 42, "query:home_sections");

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.fallbacks, 1);
    assert.equal(snapshot.dbQueriesByOrigin.neon, 1);
    assert.equal(snapshot.dbQueriesByDomain.home.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.home.totalDurationMs, 42);
  });

  it("5. Agregação de eventos por domínio (hero, trending, catalog, calendar)", () => {
    ingestCacheDiagnosticEvent({
      domain: "calendar",
      event: "neon_query",
      durationMs: 15,
      meta: { kind: "weekly" },
    });
    ingestCacheDiagnosticEvent({
      domain: "calendar",
      event: "neon_query",
      durationMs: 10,
      meta: { kind: "today" },
    });
    ingestCacheDiagnosticEvent({
      domain: "home_hero",
      event: "neon_query",
      durationMs: 25,
    });
    ingestCacheDiagnosticEvent({
      domain: "catalog",
      event: "turso_query",
      durationMs: 8,
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.dbQueriesByDomain.calendar_weekly.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.calendar_weekly.totalDurationMs, 15);
    assert.equal(snapshot.dbQueriesByDomain.calendar_daily.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.calendar_daily.totalDurationMs, 10);
    assert.equal(snapshot.dbQueriesByDomain.hero.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.hero.totalDurationMs, 25);
    assert.equal(snapshot.dbQueriesByDomain.catalog.count, 1);
    assert.equal(snapshot.dbQueriesByOrigin.neon, 3);
    assert.equal(snapshot.dbQueriesByOrigin.turso, 1);
  });

  it("6. Falha da instrumentação opera em fail-open sem interromper a execução", () => {
    assert.doesNotThrow(() => {
      // Entrada com tipos inválidos e nulos não deve lançar erro
      ingestCacheDiagnosticEvent({
        domain: (null as unknown) as string,
        event: (undefined as unknown) as string,
        durationMs: -50,
      });
      recordDbQuery((null as unknown) as "home", (null as unknown) as string, NaN);
    });
  });

  it("7. Ausência de dados sensíveis na agregação de métricas", () => {
    ingestCacheDiagnosticEvent({
      domain: "search",
      event: "neon_query",
      key: "user_token=secret_12345&password=supersecret&email=test@example.com",
      durationMs: 20,
    });

    const snapshot = getCacheMetricsSnapshot();
    const serialized = JSON.stringify(snapshot);

    assert.ok(!serialized.includes("secret_12345"), "Nenhum segredo ou token deve ser retido");
    assert.ok(!serialized.includes("supersecret"), "Nenhuma senha deve ser retida");
    assert.ok(!serialized.includes("test@example.com"), "Nenhum e-mail ou PII deve ser retido");
  });

  it("8. Detecção não intrusiva de consultas repetidas (sliding window)", () => {
    recordDbQuery("catalog", "neon", 30, "select_catalog_all");
    recordDbQuery("catalog", "neon", 25, "select_catalog_all"); // Imediatamente repetida

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.repeatedQueriesCount, 1);
  });

  it("9. Comportamento isolado em memória (representação de instância serverless)", () => {
    const snap1 = getCacheMetricsSnapshot();
    assert.equal(snap1.l1Hits, 0);

    recordCacheEvent("l1_hit");
    const snap2 = getCacheMetricsSnapshot();
    assert.equal(snap2.l1Hits, 1);

    // O snapshot retornado é imutável em relação à loja interna
    snap2.l1Hits = 999;
    assert.equal(getCacheMetricsSnapshot().l1Hits, 1);
  });
});
