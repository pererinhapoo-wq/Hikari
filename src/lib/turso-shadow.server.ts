import { createHash } from "node:crypto";
import type { TursoCatalogEnvInput } from "./turso-catalog";
import { isTursoCatalogConfigured } from "./turso-catalog";

export interface TursoShadowReadEnvInput extends TursoCatalogEnvInput {
  TURSO_CATALOG_SHADOW_READ_ENABLED?: string;
  [key: string]: string | undefined;
}

const TRUTHY_VALUES = new Set(["true", "1", "yes"]);

export function isTursoCatalogShadowReadEnabled(
  envOverride?: TursoShadowReadEnvInput,
): boolean {
  if (typeof window !== "undefined" && !envOverride) {
    return false;
  }
  const env =
    envOverride ?? (typeof process !== "undefined" ? process.env : {});
  const raw = env.TURSO_CATALOG_SHADOW_READ_ENABLED;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return TRUTHY_VALUES.has(normalized);
}

export type TursoShadowEntity =
  | "catalog_index"
  | "catalog_anime_details"
  | "catalog_episodes"
  | "catalog_search";

export interface TursoShadowComparisonResult {
  entity: TursoShadowEntity;
  match: boolean;
  neonCount?: number;
  tursoCount?: number;
  divergences?: readonly string[];
  error?: string;
  durationMs: number;
}

function sanitizeShadowValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeShadowValue(item));
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (
        key === "updatedAt" ||
        key === "createdAt" ||
        key === "publishedAt" ||
        key === "catalogUpdatedAt" ||
        key === "lastCheckedAt" ||
        key === "resolvedAt"
      ) {
        continue; // Timestamps relativos podem diferir levemente
      }
      sorted[key] = sanitizeShadowValue(obj[key]);
    }
    return sorted;
  }
  return String(val).trim();
}

function computeJsonHash(data: unknown): string {
  const sanitized = sanitizeShadowValue(data);
  const jsonStr = JSON.stringify(sanitized);
  return createHash("sha256").update(jsonStr).digest("hex");
}

export async function runTursoShadowReadComparison<T>(params: {
  entity: TursoShadowEntity;
  neonReader: () => Promise<T>;
  tursoReader: () => Promise<T>;
  envOverride?: TursoShadowReadEnvInput;
}): Promise<TursoShadowComparisonResult> {
  const start = performance.now();
  const enabled = isTursoCatalogShadowReadEnabled(params.envOverride);

  if (!enabled || !isTursoCatalogConfigured(params.envOverride)) {
    return {
      entity: params.entity,
      match: true,
      durationMs: performance.now() - start,
    };
  }

  let neonData: T;
  try {
    neonData = await params.neonReader();
  } catch (neonErr) {
    return {
      entity: params.entity,
      match: true, // Erro na fonte oficial Neon não deve ser mascarado pelo shadow
      error: `Neon read error: ${neonErr instanceof Error ? neonErr.message : String(neonErr)}`,
      durationMs: performance.now() - start,
    };
  }

  let tursoData: T | null = null;
  let tursoError: string | undefined;

  try {
    tursoData = await params.tursoReader();
  } catch (err) {
    tursoError = err instanceof Error ? err.message : String(err);
    console.warn(
      `[turso-shadow] [${params.entity}] Falha na leitura sombra do Turso (ignorado):`,
      tursoError,
    );
  }

  const durationMs = performance.now() - start;

  if (tursoError) {
    return {
      entity: params.entity,
      match: false,
      error: tursoError,
      durationMs,
    };
  }

  const neonHash = computeJsonHash(neonData);
  const tursoHash = computeJsonHash(tursoData);
  const match = neonHash === tursoHash;

  const divergences: string[] = [];
  if (!match) {
    divergences.push(`Hash mismatch between Neon (${neonHash}) and Turso (${tursoHash})`);
  }

  return {
    entity: params.entity,
    match,
    divergences,
    durationMs,
  };
}
