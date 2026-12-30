import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  BatchUploadRequestSchema,
  CATALOG_ONLY_CONFIRMATION_TOKEN,
  FOUR_DB_CONFIRMATION_TOKEN,
  THREE_DB_CONFIRMATION_TOKEN,
  LocalDbSnapshotSchema,
  SAFE_RUN_ID_RE,
} from "@/lib/turso-four-db-upload";
import {
  runCatalogPrincipal2PrepareGeneration,
  runCatalogPrincipal2SchemaCheck,
  runCatalogPrincipal2VerifyStaging,
  runFourDbCleanupGeneration,
  runFourDbGenerationStatus,
  runFourDbPublishGeneration,
  runFourDbReconcileBatch,
  runFourDbRollbackGeneration,
  runFourDbStageBatch,
  runFourDbVerification,
} from "@/lib/turso-four-db-upload.server";
import {
  guardAdminTursoRoute,
  jsonNoStore,
  readAndValidateJson,
} from "@/lib/turso-four-db-route-helpers.server";

const CatalogSnapshotSchema = LocalDbSnapshotSchema.refine(
  (snapshot) => snapshot.db === "hikari-catalog-principal",
  "O arquivo não pertence ao slot do catálogo.",
);
const CatalogBatchSchema = BatchUploadRequestSchema.extend({
  db: z.literal("hikari-catalog-principal"),
});
const CountMapSchema = z.record(z.string(), z.number().int().min(0));
const CatalogOnlyRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("schema-check"), snapshot: CatalogSnapshotSchema }),
  z.object({
    action: z.literal("prepare"),
    runId: z.string().regex(SAFE_RUN_ID_RE),
    sourceFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    snapshot: CatalogSnapshotSchema,
  }),
  z.object({ action: z.literal("status"), runId: z.string().regex(SAFE_RUN_ID_RE) }),
  z.object({ action: z.literal("batch"), batch: CatalogBatchSchema }),
  z.object({ action: z.literal("reconcile"), batch: CatalogBatchSchema }),
  z.object({
    action: z.literal("verify-staging"),
    runId: z.string().regex(SAFE_RUN_ID_RE),
    sourceFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    expectedCounts: CountMapSchema,
  }),
  z.object({
    action: z.literal("publish"),
    confirmationToken: z.literal(CATALOG_ONLY_CONFIRMATION_TOKEN),
    runId: z.string().regex(SAFE_RUN_ID_RE),
    sourceFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    expectedCounts: CountMapSchema,
  }),
  z.object({
    action: z.literal("verify"),
    runId: z.string().regex(SAFE_RUN_ID_RE),
    expectedCounts: CountMapSchema,
    expectedFts5Count: z.number().int().min(0),
  }),
  z.object({
    action: z.literal("rollback"),
    confirmationToken: z.literal(CATALOG_ONLY_CONFIRMATION_TOKEN),
    runId: z.string().regex(SAFE_RUN_ID_RE),
    reason: z.string().max(400).optional(),
  }),
  z.object({
    action: z.literal("cleanup"),
    runId: z.string().regex(SAFE_RUN_ID_RE),
    includeBackups: z.boolean().optional(),
  }),
]);

const catalogOnlyDeps = { catalogPrincipal2Only: true } as const;
const emptyCounts = {};

export const Route = createFileRoute("/api/admin/turso-import/catalog-only")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const denied = await guardAdminTursoRoute(request);
        if (denied) return denied;

        const parsed = await readAndValidateJson(request, CatalogOnlyRequestSchema, 2 * 1024 * 1024);
        if (!parsed.ok) return parsed.response;
        const action = parsed.data;

        switch (action.action) {
          case "schema-check": {
            const result = await runCatalogPrincipal2SchemaCheck(action.snapshot, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 409);
          }
          case "prepare": {
            const result = await runCatalogPrincipal2PrepareGeneration(action, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 409);
          }
          case "status": {
            const result = await runFourDbGenerationStatus(action, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 500);
          }
          case "batch": {
            const result = await runFourDbStageBatch(action.batch, catalogOnlyDeps);
            const status = result.ok ? 200 : result.classification === "transient" ? 429 : result.classification === "ambiguous" ? 503 : 400;
            return jsonNoStore(result, status);
          }
          case "reconcile": {
            const result = await runFourDbReconcileBatch(action.batch, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 409);
          }
          case "verify-staging": {
            const result = await runCatalogPrincipal2VerifyStaging(action, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 409);
          }
          case "publish": {
            const expectedCounts = {
              "hikari-catalog-principal": action.expectedCounts,
              "hikari-entities": emptyCounts,
              "hikari-episodes": emptyCounts,
              "hikari-public-read": emptyCounts,
            };
            const result = await runFourDbPublishGeneration({
              confirmationToken: THREE_DB_CONFIRMATION_TOKEN,
              publishOnlyRemaining: true,
              runId: action.runId,
              sourceFingerprintSha256: action.sourceFingerprintSha256,
              expectedCounts,
            }, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 409);
          }
          case "verify": {
            const expectedCounts = {
              "hikari-catalog-principal": action.expectedCounts,
              "hikari-entities": emptyCounts,
              "hikari-episodes": emptyCounts,
              "hikari-public-read": emptyCounts,
            };
            const result = await runFourDbVerification({
              runId: action.runId,
              expectedCounts,
              expectedFts5Count: action.expectedFts5Count,
            }, catalogOnlyDeps);
            return jsonNoStore(result, result.verified ? 200 : 409);
          }
          case "rollback": {
            const result = await runFourDbRollbackGeneration({
              confirmationToken: FOUR_DB_CONFIRMATION_TOKEN,
              runId: action.runId,
              reason: action.reason,
            }, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 409);
          }
          case "cleanup": {
            const result = await runFourDbCleanupGeneration(action, catalogOnlyDeps);
            return jsonNoStore(result, result.ok ? 200 : 500);
          }
        }
      },
    },
  },
});
