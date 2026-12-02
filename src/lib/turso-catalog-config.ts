import { TursoError } from './turso';

export function isTursoSchemaNotReadyError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof TursoError) {
    if (err.detailCode === 'SCHEMA_NOT_READY' || err.code === 'SCHEMA_NOT_READY') {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (
    msg.includes('schema_not_ready') ||
    msg.includes('no such table') ||
    msg.includes('no such column') ||
    msg.includes('version 0') ||
    msg.includes('incomplete schema')
  ) {
    return true;
  }
  return false;
}

export function logTursoSchemaFallbackWarning(reason: string, details?: unknown): void {
  console.warn(`[Turso Schema Fallback] Falling back to Neon due to schema incompatibility or uninitialized schema: ${reason}`, details);
}

export function assertTursoCatalogSchemaAndReady(schemaVersion: number, hasRequiredTables: boolean): void {
  if (schemaVersion <= 0 || !hasRequiredTables) {
    throw new TursoError(
      'Turso catalog schema is not ready (version 0 or missing tables/indexes)',
      'SCHEMA_NOT_READY',
      503,
      'SCHEMA_NOT_READY'
    );
  }
}
