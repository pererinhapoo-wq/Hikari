export type CatalogReadSource = "neon" | "turso";

export type TursoConfigReason =
  | "ok"
  | "missing_both"
  | "missing_url"
  | "missing_token"
  | "invalid_url"
  | "unsupported_protocol"
  | "browser_env";

export interface TursoErrorOptions {
  code?: string;
  reason?: TursoConfigReason | string;
  statusCode?: number;
  detailCode?: string;
  cause?: unknown;
}

export class TursoError extends Error {
  public readonly code: string;
  public readonly reason?: string;
  public readonly detailCode?: string;
  public readonly statusCode?: number;

  constructor(
    message: string,
    codeOrOptions: string | TursoErrorOptions = "TURSO_ERROR",
    statusCode?: number,
    detailCode?: string,
  ) {
    const opts: TursoErrorOptions =
      typeof codeOrOptions === "string"
        ? { code: codeOrOptions, statusCode, detailCode }
        : codeOrOptions;
    super(
      message,
      opts.cause !== undefined ? { cause: opts.cause } : undefined,
    );
    this.name = "TursoError";
    this.code = opts.code ?? "TURSO_ERROR";
    this.reason = opts.reason;
    this.statusCode = opts.statusCode;
    this.detailCode = opts.detailCode;
  }
}

export function getConfiguredCatalogReadSource(
  envOverride?: Record<string, string | undefined>,
): CatalogReadSource {
  const env =
    envOverride ??
    (typeof process !== "undefined" && process.env
      ? (process.env as Record<string, string | undefined>)
      : {});
  const raw =
    typeof env.HIKARI_CATALOG_READ_SOURCE === "string"
      ? env.HIKARI_CATALOG_READ_SOURCE.trim().toLowerCase()
      : "";
  if (raw === "turso") {
    return "turso";
  }
  return "neon";
}

export function isTursoSchemaNotReadyError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof TursoError) {
    if (
      err.detailCode === "SCHEMA_NOT_READY" ||
      err.code === "SCHEMA_NOT_READY"
    ) {
      return true;
    }
  }
  const msg =
    err instanceof Error
      ? err.message.toLowerCase()
      : String(err).toLowerCase();
  return (
    msg.includes("schema_not_ready") ||
    msg.includes("no such table") ||
    msg.includes("no such column") ||
    msg.includes("version 0") ||
    msg.includes("incomplete schema")
  );
}

export function logTursoSchemaFallbackWarning(
  reason: string,
  details?: unknown,
): void {
  console.warn(
    `[Turso Schema Fallback] Falling back to Neon due to schema incompatibility or uninitialized schema: ${reason}`,
    details,
  );
}
