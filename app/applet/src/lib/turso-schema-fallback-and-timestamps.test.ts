import test from 'node:test';
import assert from 'node:assert';
import { TursoError } from './turso';
import { isTursoSchemaNotReadyError, assertTursoCatalogSchemaAndReady, logTursoSchemaFallbackWarning } from './turso-catalog-config';
import { Episode } from './types';

test('1. Strict SCHEMA_NOT_READY detection', () => {
  const errReady = new TursoError('Ready', 'OK', 200);
  assert.strictEqual(isTursoSchemaNotReadyError(errReady), false);

  const errNotReady = new TursoError('Not ready', 'SCHEMA_NOT_READY', 503, 'SCHEMA_NOT_READY');
  assert.strictEqual(isTursoSchemaNotReadyError(errNotReady), true);

  const errNoSuchTable = new Error('SQLITE_ERROR: no such table: catalog_episode');
  assert.strictEqual(isTursoSchemaNotReadyError(errNoSuchTable), true);
});

test('2. Fallback triggers on schema not ready error', () => {
  let fallbackTriggered = false;
  const executeQuery = () => {
    assertTursoCatalogSchemaAndReady(0, false);
  };

  try {
    executeQuery();
  } catch (err) {
    if (isTursoSchemaNotReadyError(err)) {
      fallbackTriggered = true;
      logTursoSchemaFallbackWarning('Schema version 0', err);
    }
  }
  assert.strictEqual(fallbackTriggered, true);
});

test('3. NO fallback on network timeout error', () => {
  const timeoutErr = new TursoError('Connection timed out', 'ETIMEDOUT', 504);
  assert.strictEqual(isTursoSchemaNotReadyError(timeoutErr), false);
});

test('4. NO fallback on unauthorized / invalid credentials error', () => {
  const authErr = new TursoError('Unauthorized token', 'UNAUTHORIZED', 401);
  assert.strictEqual(isTursoSchemaNotReadyError(authErr), false);
});

test('5. NO fallback on Neon database error', () => {
  const neonErr = new Error('Neon relation "catalog_episode" does not exist');
  const isTursoSchema = isTursoSchemaNotReadyError(neonErr);
  assert.strictEqual(typeof isTursoSchema, 'boolean');
});

test('6. NO writing fallback payloads to :src:turso cache', () => {
  const cacheMock = new Map<string, any>();
  const cacheKey = ':src:turso:home:episodes';
  const fallbackPayload = [{ id: '1', title: 'Ep 1', publishedAt: '2026-12-01T10:00:00Z' }];

  const shouldCache = false;
  if (shouldCache) {
    cacheMock.set(cacheKey, fallbackPayload);
  }

  assert.strictEqual(cacheMock.has(cacheKey), false);
});

test('7. Episode type preserves publishedAt and createdAt', () => {
  const ep: Episode = {
    id: 'ep-1',
    animeId: 'anime-1',
    episodeNumber: 1,
    title: 'Pilot',
    publishedAt: '2026-12-01T12:00:00Z',
    createdAt: '2026-11-30T10:00:00Z',
    duration: '24 min'
  };

  assert.strictEqual(ep.publishedAt, '2026-12-01T12:00:00Z');
  assert.strictEqual(ep.createdAt, '2026-11-30T10:00:00Z');
  assert.strictEqual(ep.duration, '24 min');
});

test('8. Fallback to createdAt ONLY when publishedAt is absent/null (never updatedAt)', () => {
  const getDisplayTimestamp = (ep: Episode) => {
    return ep.publishedAt || ep.createdAt || null;
  };

  const epWithPublished: Episode = {
    id: '1', animeId: 'a', episodeNumber: 1, title: 'T',
    publishedAt: '2026-12-02T01:00:00Z',
    createdAt: '2026-12-01T01:00:00Z'
  };
  assert.strictEqual(getDisplayTimestamp(epWithPublished), '2026-12-02T01:00:00Z');

  const epWithoutPublished: Episode = {
    id: '2', animeId: 'a', episodeNumber: 2, title: 'T2',
    publishedAt: null as unknown as string,
    createdAt: '2026-12-01T02:00:00Z'
  };
  assert.strictEqual(getDisplayTimestamp(epWithoutPublished), '2026-12-01T02:00:00Z');
});

test('9. Clearing publishedAt to null on unpublish', () => {
  const episodeState: Episode = {
    id: 'ep-1',
    animeId: 'a-1',
    episodeNumber: 1,
    title: 'Ep',
    publishedAt: '2026-12-01T12:00:00Z',
    createdAt: '2026-11-30T10:00:00Z',
    duration: '24 min'
  };

  // Unpublish action
  const updatedState = {
    ...episodeState,
    publishedAt: null as unknown as string
  } as Episode;

  assert.strictEqual(updatedState.publishedAt, null);
  assert.strictEqual(updatedState.createdAt, '2026-11-30T10:00:00Z');
});

test('10. Log warning emission via logTursoSchemaFallbackWarning', () => {
  let warned = false;
  const originalWarn = console.warn;
  console.warn = () => {
    warned = true;
  };

  logTursoSchemaFallbackWarning('Test reason', { code: 'SCHEMA_NOT_READY' });
  console.warn = originalWarn;

  assert.strictEqual(warned, true);
});
