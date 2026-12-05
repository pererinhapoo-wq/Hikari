import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import type { Sql } from "@/lib/db";
import {
  appendSocialLedgerEventInTx,
  canonicalJsonStringify,
  canonicalizeRecordedAt,
  claimSocialOperationInTx,
  computeEventHash,
  computeManifestLeafHash,
  computeManifestsMerkleRoot,
  computeMerkleRoot,
  computeRequestFingerprint,
  createSocialCheckpointInTx,
  deriveScopedLedgerOperationId,
  finalizeSocialOperationInTx,
  formatRelationshipAggregateId,
  generateCanonicalDedupKey,
  generateManifestMerkleProof,
  generateMerkleProof,
  lockSocialAggregatesInTx,
  reserveAggregateVersionInTx,
  SocialLedgerConflictError,
  SocialLedgerIntegrityError,
  SocialLedgerValidationError,
  sortAggregateIdsCanonical,
  verifyAggregateLedgerChain,
  verifyEventHash,
  verifyGlobalLedgerIntegrity,
  verifyManifestMerkleProof,
  verifyMerkleProof,
  verifySocialCheckpoint,
  ZERO_HASH,
} from "./social-ledger";

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

function wrapPGlite(executor: Pick<PGlite, "query">, pg?: PGlite): Sql {
  const run = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const res = await executor.query<T>(text, params);
    return res.rows;
  };

  const sqlFn = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let query = strings[0];
    const params: unknown[] = [];
    for (let i = 0; i < values.length; i += 1) {
      params.push(values[i]);
      query += `$${params.length}${strings[i + 1]}`;
    }
    return run<T>(query, params);
  }) as unknown as Sql;

  sqlFn.query = run;
  if (pg) {
    sqlFn.transaction = <T>(fn: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => fn(wrapPGlite(tx)));
  }

  return sqlFn;
}

async function setupTestDb(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite({
    parsers: {
      [OID_INT8]: Number,
      [OID_DATE]: identity,
      [OID_INTERVAL]: identity,
    },
  });
  await pg.waitReady;

  const migration0001 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0001_social_follow.sql"),
    "utf8",
  );
  const migration0002 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0002_social_outbox.sql"),
    "utf8",
  );
  const migration0003 = fs.readFileSync(
    path.join(process.cwd(), "migrations/social/0003_social_ledger.sql"),
    "utf8",
  );

  await pg.exec(migration0001);
  await pg.exec(migration0002);
  await pg.exec(migration0003);

  return { pg, sql: wrapPGlite(pg, pg) };
}

test("Social Ledger — Canonical DedupKey binary composition rejects boundary/delimiter ambiguity and invalid values", () => {
  const k1 = generateCanonicalDedupKey({
    operationId: "op-test-12345",
    aggregateId: "rel:user_a:user_b",
    aggregateVersion: 1,
    eventSeq: 0,
    eventType: "follow_created",
  });
  const k2 = generateCanonicalDedupKey({
    operationId: "op-test-12345",
    aggregateId: "rel:user_a:user_b",
    aggregateVersion: 1,
    eventSeq: 0,
    eventType: "follow_created",
  });
  assert.match(k1, /^[0-9a-f]{64}$/);
  assert.equal(k1, k2);

  // Delimiter collision immunity (`|`, `:`, `\0`)
  const delimA = generateCanonicalDedupKey({
    operationId: "op|1",
    aggregateId: "agg:2",
    aggregateVersion: 1,
    eventSeq: 0,
    eventType: "follow_created",
  });
  const delimB = generateCanonicalDedupKey({
    operationId: "op",
    aggregateId: "1|agg:2",
    aggregateVersion: 1,
    eventSeq: 0,
    eventType: "follow_created",
  });
  assert.notEqual(delimA, delimB);

  // Multibyte Unicode accepted within UTF-8 byte bounds and rejected if > maxBytes
  const unicodeKey = generateCanonicalDedupKey({
    operationId: "ação-🌟-001",
    aggregateId: "rel:ação:alvo",
    aggregateVersion: 2,
    eventSeq: 1,
    eventType: "follow_created",
  });
  assert.match(unicodeKey, /^[0-9a-f]{64}$/);

  const tooManyUtf8Bytes = "🌟".repeat(33); // 33 * 4 = 132 bytes > 128
  assert.throws(
    () =>
      generateCanonicalDedupKey({
        operationId: tooManyUtf8Bytes,
        aggregateId: "rel:a:b",
        aggregateVersion: 1,
        eventSeq: 0,
        eventType: "follow_created",
      }),
    SocialLedgerValidationError,
  );

  // Whitespace, empty, negative, float, NaN, out-of-range
  assert.throws(
    () =>
      generateCanonicalDedupKey({
        operationId: " op-padded ",
        aggregateId: "rel:a:b",
        aggregateVersion: 1,
        eventSeq: 0,
        eventType: "follow_created",
      }),
    SocialLedgerValidationError,
  );
  assert.throws(
    () =>
      generateCanonicalDedupKey({
        operationId: "op-123456",
        aggregateId: "rel:a:b",
        aggregateVersion: 0,
        eventSeq: 0,
        eventType: "follow_created",
      }),
    SocialLedgerValidationError,
  );
  assert.throws(
    () =>
      generateCanonicalDedupKey({
        operationId: "op-123456",
        aggregateId: "rel:a:b",
        aggregateVersion: 1.5,
        eventSeq: 0,
        eventType: "follow_created",
      }),
    SocialLedgerValidationError,
  );
  assert.throws(
    () =>
      generateCanonicalDedupKey({
        operationId: "op-123456",
        aggregateId: "rel:a:b",
        aggregateVersion: Number.NaN,
        eventSeq: 0,
        eventType: "follow_created",
      }),
    SocialLedgerValidationError,
  );
  assert.throws(
    () =>
      generateCanonicalDedupKey({
        operationId: "op-123456",
        aggregateId: "rel:a:b",
        aggregateVersion: 1,
        eventSeq: 65536,
        eventType: "follow_created",
      }),
    SocialLedgerValidationError,
  );
});

test("Social Ledger — Canonical JSON and high-resolution recordedAt precision preservation", () => {
  const obj1 = { b: 2, a: 1, omitted: undefined, nested: { z: 9, y: 8 } };
  const obj2 = { nested: { y: 8, z: 9 }, a: 1, b: 2 };
  assert.equal(canonicalJsonStringify(obj1), canonicalJsonStringify(obj2));
  assert.equal(
    canonicalJsonStringify({ a: 1, b: undefined }),
    canonicalJsonStringify(JSON.parse(JSON.stringify({ a: 1, b: undefined }))),
  );

  // Milliseconds and microseconds MUST affect recordedAt & eventHash
  assert.notEqual(
    canonicalizeRecordedAt("2026-12-05T12:00:00.001Z"),
    canonicalizeRecordedAt("2026-12-05T12:00:00.002Z"),
  );
  assert.notEqual(
    canonicalizeRecordedAt("2026-12-05T12:00:00.123456Z"),
    canonicalizeRecordedAt("2026-12-05T12:00:00.123789Z"),
  );

  const baseEvent = {
    aggregateId: "rel:alice:bob",
    aggregateVersion: 1,
    eventSeq: 0,
    eventType: "follow_created",
    operationId: "op-12345678",
    actorId: "alice",
    targetUserId: "bob",
    payload: { source: "test" },
    epochId: "epoch-1",
    previousHash: ZERO_HASH,
  };

  const hMs1 = computeEventHash({
    ...baseEvent,
    recordedAt: "2026-12-05T12:00:00.001Z",
  });
  const hMs2 = computeEventHash({
    ...baseEvent,
    recordedAt: "2026-12-05T12:00:00.002Z",
  });
  const hUs1 = computeEventHash({
    ...baseEvent,
    recordedAt: "2026-12-05T12:00:00.123456Z",
  });
  const hUs2 = computeEventHash({
    ...baseEvent,
    recordedAt: "2026-12-05T12:00:00.123789Z",
  });
  assert.notEqual(hMs1, hMs2);
  assert.notEqual(hUs1, hUs2);
});

test("Social Ledger — Merkle Tree, Proof generation/verification, and domain separation", () => {
  const emptyRoot = computeMerkleRoot([]);
  assert.match(emptyRoot, /^[0-9a-f]{64}$/);

  const singleLeaf =
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const singleRoot = computeMerkleRoot([singleLeaf]);
  assert.equal(singleRoot, singleLeaf);

  const manifests = [
    {
      aggregateId: "rel:z:a",
      lastVersion: 2,
      lastEventSeq: 0,
      lastEventHash:
        "1111111111111111111111111111111111111111111111111111111111111111",
      epochId: "epoch-1",
    },
    {
      aggregateId: "rel:a:b",
      lastVersion: 1,
      lastEventSeq: 0,
      lastEventHash:
        "2222222222222222222222222222222222222222222222222222222222222222",
      epochId: "epoch-1",
    },
    {
      aggregateId: "rel:m:n",
      lastVersion: 4,
      lastEventSeq: 1,
      lastEventHash:
        "3333333333333333333333333333333333333333333333333333333333333333",
      epochId: "epoch-1",
    },
  ];

  // Canonical sort invariant to input ordering
  const rootA = computeManifestsMerkleRoot(manifests);
  const rootB = computeManifestsMerkleRoot([...manifests].reverse());
  assert.equal(rootA, rootB);

  const proof = generateManifestMerkleProof(manifests, "rel:m:n");
  assert.equal(proof.rootHash, rootA);
  assert.equal(
    verifyManifestMerkleProof(manifests[2], proof, rootA),
    true,
  );
  assert.equal(
    verifyManifestMerkleProof(
      { ...manifests[2], lastVersion: 99 },
      proof,
      rootA,
    ),
    false,
  );

  // Leaf/Node domain separation check
  const leafHash = computeManifestLeafHash(manifests[0]);
  const directProof = generateMerkleProof(
    manifests.map(computeManifestLeafHash),
    0,
  );
  assert.equal(verifyMerkleProof(directProof), true);
  assert.notEqual(
    computeMerkleRoot([leafHash, leafHash]),
    computeMerkleRoot([computeManifestLeafHash(manifests[1]), leafHash]),
  );
});

test("Social Ledger — Modelo A, Hash Chain, Append-Only DB triggers, and Checkpoint Verification in PGlite (sin sql.json)", async () => {
  const { pg, sql } = await setupTestDb();

  const aggA = formatRelationshipAggregateId("user_a", "user_b");
  const aggB = formatRelationshipAggregateId("user_b", "user_a");
  assert.deepEqual(sortAggregateIdsCanonical([aggB, aggA]), [aggA, aggB]);

  const opId1 = deriveScopedLedgerOperationId("user_a", "op-client-001");
  const fp1 = computeRequestFingerprint({
    actorId: "user_a",
    targetUserId: "user_b",
    operationType: "follow",
  });

  await sql.transaction!(async (tx) => {
    await lockSocialAggregatesInTx(tx, [aggB, aggA]);
    const claim = await claimSocialOperationInTx(tx, {
      operationId: opId1,
      actorId: "user_a",
      operationType: "follow",
      requestFingerprint: fp1,
    });
    assert.equal(claim.claimed, true);

    const ver = await reserveAggregateVersionInTx(tx, aggA);
    assert.equal(ver, 1);

    const appended = await appendSocialLedgerEventInTx(tx, {
      eventType: "follow_created",
      actorId: "user_a",
      targetUserId: "user_b",
      operationId: opId1,
      aggregateId: aggA,
      aggregateVersion: ver,
      eventSeq: 0,
      payload: { source: "test", tags: ["b", "a"], meta: undefined },
    });

    assert.ok(appended.eventId > 0);
    assert.equal(appended.previousHash, ZERO_HASH);

    await finalizeSocialOperationInTx(tx, {
      operationId: opId1,
      resultSummary: { status: "following" },
    });
  });

  // Replay and Conflict checks in Modelo A
  await sql.transaction!(async (tx) => {
    const replay = await claimSocialOperationInTx(tx, {
      operationId: opId1,
      actorId: "user_a",
      operationType: "follow",
      requestFingerprint: fp1,
    });
    assert.equal(replay.claimed, false);
    assert.deepEqual(replay.operation.resultSummary, { status: "following" });

    await assert.rejects(
      () =>
        claimSocialOperationInTx(tx, {
          operationId: opId1,
          actorId: "user_a",
          operationType: "unfollow",
          requestFingerprint: fp1,
        }),
      SocialLedgerConflictError,
    );
  });

  // Append a second version & two sequential events in same version
  const opId2 = deriveScopedLedgerOperationId("user_a", "op-client-002");
  const fp2 = computeRequestFingerprint({
    actorId: "user_a",
    targetUserId: "user_b",
    operationType: "unfollow",
  });

  await sql.transaction!(async (tx) => {
    await lockSocialAggregatesInTx(tx, [aggA]);
    await claimSocialOperationInTx(tx, {
      operationId: opId2,
      actorId: "user_a",
      operationType: "unfollow",
      requestFingerprint: fp2,
    });
    const ver2 = await reserveAggregateVersionInTx(tx, aggA);
    assert.equal(ver2, 2);

    const e1 = await appendSocialLedgerEventInTx(tx, {
      eventType: "follow_removed",
      actorId: "user_a",
      targetUserId: "user_b",
      operationId: opId2,
      aggregateId: aggA,
      aggregateVersion: ver2,
      eventSeq: 0,
      payload: {},
    });

    const e2 = await appendSocialLedgerEventInTx(tx, {
      eventType: "follow_request_cancelled",
      actorId: "user_a",
      targetUserId: "user_b",
      operationId: opId2,
      aggregateId: aggA,
      aggregateVersion: ver2,
      eventSeq: 1,
      payload: {},
    });

    assert.equal(e2.previousHash, e1.eventHash);
    await finalizeSocialOperationInTx(tx, {
      operationId: opId2,
      resultSummary: { status: "none" },
    });
  });

  // Independent verification of chain + global integrity + single event hash
  const aggVerify = await verifyAggregateLedgerChain(sql, aggA);
  assert.equal(aggVerify.valid, true);
  assert.equal(aggVerify.eventCount, 3);
  assert.equal(aggVerify.lastVersion, 2);
  assert.equal(aggVerify.lastEventSeq, 1);

  const globalVerify = await verifyGlobalLedgerIntegrity(sql);
  assert.equal(globalVerify.valid, true);
  assert.equal(globalVerify.totalEvents, 3);

  const storedEvents = await sql<{
    epochId: string;
    eventType: string;
    actorId: string;
    targetUserId: string;
    operationId: string;
    aggregateId: string;
    aggregateVersion: number;
    eventSeq: number;
    payload: unknown;
    previousHash: string;
    eventHash: string;
    recordedAt: string;
  }>`
    SELECT
      "epochId", "eventType", "actorId", "targetUserId", "operationId",
      "aggregateId", "aggregateVersion", "eventSeq", "payload",
      "previousHash", "eventHash",
      to_char("recordedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
    FROM "social_ledger_events"
    ORDER BY "id" ASC
  `;
  for (const ev of storedEvents) {
    assert.equal(verifyEventHash(ev), true);
  }

  // Create and verify Checkpoint
  const cp = await sql.transaction!(async (tx) =>
    createSocialCheckpointInTx(tx),
  );
  const cpVerify = await verifySocialCheckpoint(sql, cp.checkpointId);
  assert.equal(cpVerify.valid, true);
  assert.equal(cpVerify.matchesCurrentState, true);
  assert.equal(cpVerify.externalAnchorVerified, false);

  // Append-only trigger blocks UPDATE, DELETE, TRUNCATE
  await assert.rejects(
    () => pg.exec(`UPDATE "social_ledger_events" SET "eventType" = 'tampered'`),
    /append-only/i,
  );
  await assert.rejects(
    () => pg.exec(`DELETE FROM "social_ledger_events"`),
    /append-only/i,
  );
  await assert.rejects(
    () => pg.exec(`TRUNCATE TABLE "social_ledger_events"`),
    /append-only/i,
  );

  // Monotonic ordering error guard inside appendSocialLedgerEventInTx
  const opId3 = deriveScopedLedgerOperationId("user_a", "op-client-003");
  await assert.rejects(
    () =>
      sql.transaction!(async (tx) => {
        await lockSocialAggregatesInTx(tx, [aggA]);
        await claimSocialOperationInTx(tx, {
          operationId: opId3,
          actorId: "user_a",
          operationType: "follow",
          requestFingerprint: fp1,
        });
        await appendSocialLedgerEventInTx(tx, {
          eventType: "follow_created",
          actorId: "user_a",
          targetUserId: "user_b",
          operationId: opId3,
          aggregateId: aggA,
          aggregateVersion: 1,
          eventSeq: 0,
        });
      }),
    SocialLedgerIntegrityError,
  );

  // Rollback guarantees ZERO orphaned pending rows in social_operations
  const op3Check = await sql`
    SELECT * FROM "social_operations" WHERE "operationId" = ${opId3}
  `;
  assert.equal(op3Check.length, 0);
});
