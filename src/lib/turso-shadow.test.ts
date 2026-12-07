import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isTursoCatalogShadowReadEnabled,
  runTursoShadowReadComparison,
} from "./turso-shadow.server";

test("1. Shadow read respects TURSO_CATALOG_SHADOW_READ_ENABLED flag", () => {
  assert.equal(isTursoCatalogShadowReadEnabled({}), false);
  assert.equal(
    isTursoCatalogShadowReadEnabled({ TURSO_CATALOG_SHADOW_READ_ENABLED: "false" }),
    false,
  );
  assert.equal(
    isTursoCatalogShadowReadEnabled({ TURSO_CATALOG_SHADOW_READ_ENABLED: "true" }),
    true,
  );
  assert.equal(
    isTursoCatalogShadowReadEnabled({ TURSO_CATALOG_SHADOW_READ_ENABLED: "1" }),
    true,
  );
});

test("2. Shadow read comparison matches identical structures", async () => {
  const payload = { id: "anime-1", title: "Frieren", count: 28 };
  const res = await runTursoShadowReadComparison({
    entity: "catalog_anime_details",
    neonReader: async () => payload,
    tursoReader: async () => ({ ...payload }),
    envOverride: {
      TURSO_CATALOG_SHADOW_READ_ENABLED: "true",
      TURSO_CATALOG_DATABASE_URL: "libsql://dummy.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "dummy-token",
    },
  });
  assert.equal(res.match, true);
  assert.equal(res.error, undefined);
});

test("3. Shadow read comparison detects divergences without throwing", async () => {
  const neonPayload = { id: "anime-1", title: "Frieren" };
  const tursoPayload = { id: "anime-1", title: "Frieren (Divergent)" };
  const res = await runTursoShadowReadComparison({
    entity: "catalog_anime_details",
    neonReader: async () => neonPayload,
    tursoReader: async () => tursoPayload,
    envOverride: {
      TURSO_CATALOG_SHADOW_READ_ENABLED: "true",
      TURSO_CATALOG_DATABASE_URL: "libsql://dummy.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "dummy-token",
    },
  });
  assert.equal(res.match, false);
  assert.ok(res.divergences && res.divergences.length > 0);
});

test("4. Shadow read suppresses Turso failure gracefully without affecting Neon result", async () => {
  const neonPayload = { id: "anime-1", title: "Frieren" };
  const res = await runTursoShadowReadComparison({
    entity: "catalog_anime_details",
    neonReader: async () => neonPayload,
    tursoReader: async () => {
      throw new Error("Turso connection timeout after 10000ms");
    },
    envOverride: {
      TURSO_CATALOG_SHADOW_READ_ENABLED: "true",
      TURSO_CATALOG_DATABASE_URL: "libsql://dummy.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "dummy-token",
    },
  });
  assert.equal(res.match, false);
  assert.ok(res.error?.includes("Turso connection timeout"));
});

test("5. Neon response does not await Turso and handles unhandled rejections safely", async () => {
  let tursoCalled = false;
  let tursoResolve!: (v: unknown) => void;
  const tursoPromise = new Promise((res) => {
    tursoResolve = res;
  });

  const neonReader = async () => "neon-response-fast";
  const tursoReader = async () => {
    tursoCalled = true;
    await tursoPromise;
    return "turso-response-slow";
  };

  const start = Date.now();
  const shadowPromise = runTursoShadowReadComparison({
    entity: "catalog_index",
    neonReader,
    tursoReader,
    envOverride: {
      TURSO_CATALOG_SHADOW_READ_ENABLED: "true",
      TURSO_CATALOG_DATABASE_URL: "libsql://dummy.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "dummy-token",
    },
  });

  // Simulando fire-and-forget: não aguardamos shadowPromise imediatamente para o retorno do Neon
  const neonResult = await neonReader();
  assert.equal(neonResult, "neon-response-fast");
  assert.equal(tursoCalled, true);

  // Agora liberamos o Turso
  tursoResolve("turso-response-slow");
  const shadowResult = await shadowPromise;
  assert.equal(shadowResult.match, false); // Diferentes strings

  // Testando rejeição assíncrona não tratada (tursoReader lança erro assíncrono)
  const failingShadow = runTursoShadowReadComparison({
    entity: "catalog_anime_details",
    neonReader: async () => "neon-ok",
    tursoReader: async () => {
      throw new Error("Turso async crash");
    },
    envOverride: {
      TURSO_CATALOG_SHADOW_READ_ENABLED: "true",
      TURSO_CATALOG_DATABASE_URL: "libsql://dummy.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "dummy-token",
    },
  });
  const failRes = await failingShadow;
  assert.equal(failRes.error, "Turso async crash");
});
