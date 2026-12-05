import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  AUTHORITATIVE_OUTBOX_COVERAGE,
  BackfillConfigurationError,
  BackfillInfrastructureError,
  BackfillSecurityError,
  CUTOVER_WRITE_LOCK,
  classifyRecord,
  parseCliArgs,
  runBackfill,
  sanitizeErrorMessage,
  validateDatabaseConnections,
  validateOperationalBarrier,
} from "./backfill-social.mjs";

const VALID_CORE_URL =
  "postgresql://core_reader:secret_core@ep-byzantium-ferry.neon.tech/hikari_core";
const VALID_SOCIAL_URL =
  "postgresql://social_reader:secret_social@ep-lime-fence.neon.tech/hikari_social";

const SILENT_LOGGER = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

async function createCorePglite() {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "user_follow" (
      "followerId" TEXT NOT NULL,
      "followingId" TEXT NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("followerId", "followingId")
    );
  `);
  return pg;
}

async function createSocialPglite() {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "user_follow" (
      "followerId" TEXT NOT NULL,
      "followingId" TEXT NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("followerId", "followingId")
    );

    CREATE TABLE "user_follow_request" (
      "requesterId" TEXT NOT NULL,
      "targetId" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("requesterId", "targetId")
    );

    CREATE TABLE "social_outbox_events" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "eventType" TEXT NOT NULL,
      "actorId" TEXT NOT NULL,
      "targetUserId" TEXT NOT NULL,
      "dedupKey" TEXT NOT NULL UNIQUE,
      "payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "attempts" INTEGER NOT NULL DEFAULT 0,
      "lastError" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "processedAt" TIMESTAMPTZ,
      "nextAttemptAt" TIMESTAMPTZ,
      "lockedAt" TIMESTAMPTZ
    );
  `);
  return pg;
}

function createTrackedPoolFactory({
  corePg,
  socialPg,
  failCoreConnect = false,
  failSocialConnect = false,
  onQuery = null,
}) {
  const tracker = {
    createdPools: [],
    acquiredClients: 0,
    releasedClients: 0,
    endedPools: 0,
    queriesByRole: { core: [], social: [] },
    poolUrlsByRole: {},
  };

  const poolFactory = (connectionString, role) => {
    tracker.createdPools.push({ connectionString, role });
    tracker.poolUrlsByRole[role] = connectionString;
    const targetPg = role === "core" ? corePg : socialPg;
    let poolEnded = false;

    return {
      connect: async () => {
        if (role === "core" && failCoreConnect) {
          throw new Error(`connect ECONNREFUSED ${connectionString}`);
        }
        if (role === "social" && failSocialConnect) {
          throw new Error(`password authentication failed for ${connectionString}`);
        }
        tracker.acquiredClients += 1;
        let released = false;

        return {
          query: async (text, params = []) => {
            tracker.queriesByRole[role].push({ text, params });
            if (onQuery) {
              const override = await onQuery({ role, text, params });
              if (override !== undefined) return override;
            }
            const res = await targetPg.query(text, params);
            return { rows: res.rows };
          },
          release: () => {
            if (!released) {
              released = true;
              tracker.releasedClients += 1;
            }
          },
        };
      },
      end: async () => {
        if (!poolEnded) {
          poolEnded = true;
          tracker.endedPools += 1;
        }
      },
    };
  };

  return { poolFactory, tracker };
}

function wrapDirectClient(pg) {
  return {
    query: async (text, params = []) => {
      const res = await pg.query(text, params);
      return { rows: res.rows };
    },
  };
}

test("1. Validação de origem — invalid_source_record para IDs nulos, vazios, espaços, self-follow e createdAt inválido", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);
  const validTs = "2026-06-01T12:00:00.000Z";

  const invalidCases = [
    null,
    undefined,
    "invalid",
    { followerId: null, followingId: "user_b", createdAt: validTs },
    { followerId: "user_a", followingId: null, createdAt: validTs },
    { followerId: undefined, followingId: "user_b", createdAt: validTs },
    { followerId: "", followingId: "user_b", createdAt: validTs },
    { followerId: "user_a", followingId: "", createdAt: validTs },
    { followerId: "   ", followingId: "user_b", createdAt: validTs },
    { followerId: "user_a", followingId: "\t\n ", createdAt: validTs },
    { followerId: 123, followingId: "user_b", createdAt: validTs },
    { followerId: "user_a", followingId: "user_a", createdAt: validTs },
    { followerId: " user_a ", followingId: "user_a", createdAt: validTs },
    { followerId: " user_a", followingId: "user_b", createdAt: validTs },
    { followerId: "user_a", followingId: "user_b ", createdAt: validTs },
    { followerId: "user_a", followingId: "user_b" },
    { followerId: "user_a", followingId: "user_b", createdAt: undefined },
    { followerId: "user_a", followingId: "user_b", createdAt: null },
    { followerId: "user_a", followingId: "user_b", createdAt: "" },
    { followerId: "user_a", followingId: "user_b", createdAt: "not-a-valid-date" },
    { followerId: "user_a", followingId: "user_b", createdAt: new Date("invalid") },
    { followerId: "user_a", followingId: "user_b", createdAt: 1700000000000 },
  ];

  for (const record of invalidCases) {
    assert.equal(
      await classifyRecord({ record, socialClient }),
      "invalid_source_record",
    );
  }
});

test("2. Destino existente — already_present, timestamps divergentes e duplicidade após .trim()", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);
  const ts = "2026-06-01T12:00:00.000Z";
  const otherTs = "2026-06-02T12:00:00.000Z";

  await socialPg.query(
    `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt") VALUES ('user_a', 'user_b', $1)`,
    [ts],
  );

  assert.equal(
    await classifyRecord({
      record: { followerId: "user_a", followingId: "user_b", createdAt: ts },
      socialClient,
    }),
    "already_present",
  );

  assert.equal(
    await classifyRecord({
      record: { followerId: "user_a", followingId: "user_b", createdAt: otherTs },
      socialClient,
    }),
    "blocked_conflict",
  );

  const seenPairs = new Set();
  assert.equal(
    await classifyRecord({
      record: { followerId: "user_a", followingId: "user_b", createdAt: ts },
      socialClient,
      seenPairs,
    }),
    "already_present",
  );
  assert.equal(
    await classifyRecord({
      record: { followerId: " user_a ", followingId: " user_b ", createdAt: ts },
      socialClient,
      seenPairs,
    }),
    "blocked_conflict",
  );
});

test("3. Fronteira temporal artificial desabilitada — coverageVerified, coverageStartAt, clockSkewMs=0 e CLI", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);

  assert.equal(AUTHORITATIVE_OUTBOX_COVERAGE.available, false);

  // 3.1 Outbox vazia bloqueia mesmo com tentativa de parâmetros artificiais em memória
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "u_empty_1",
        followingId: "u_empty_2",
        createdAt: "2026-06-10T10:00:00.000Z",
      },
      socialClient,
      temporalBoundary: {
        coverageVerified: true,
        coverageStartAt: "2020-01-01T00:00:00.000Z",
      },
      clockSkewMs: 0,
    }),
    "blocked_possible_unfollow",
  );

  // 3.2 Outbox parcialmente preenchida (evento de outro par) + coverageVerified: true + coverageStartAt artificial + clockSkewMs: 0
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt")
     VALUES ('new_follower', 'other_a', 'other_b', 'partial-outbox-1', 'processed', '2026-06-01T00:00:00.000Z')`,
  );

  assert.equal(
    await classifyRecord({
      record: {
        followerId: "u_partial_1",
        followingId: "u_partial_2",
        createdAt: "2026-06-10T10:00:00.000Z",
      },
      socialClient,
      temporalBoundary: {
        coverageVerified: true,
        coverageStartAt: "2026-06-01T00:00:00.000Z",
      },
      clockSkewMs: 0,
    }),
    "blocked_possible_unfollow",
  );

  // 3.3 Tentativas de habilitar safe_to_insert ou fronteira temporal pela CLI são bloqueadas
  const forbiddenCliFlags = [
    ["--safe-to-insert"],
    ["--safe-to-insert=true"],
    ["--allow-safe-insert"],
    ["--temporal-boundary=2026-06-01T00:00:00Z"],
    ["--coverage-verified=true"],
    ["--coverage-start-at=2026-06-01T00:00:00Z"],
    ["--clock-skew=0"],
  ];

  for (const argv of forbiddenCliFlags) {
    assert.throws(() => parseCliArgs(argv), BackfillSecurityError);
  }
});

test("4. Sequências combinadas — Follow -> unfollow -> follow", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);

  // 4a. Follow -> unfollow -> follow sem linha ativa em user_follow no SOCIAL -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('new_follower', 'fuf_a', 'fuf_b', 'fuf-1', 'processed', '2026-06-01T10:00:00.000Z'),
      ('unfollow',     'fuf_a', 'fuf_b', 'fuf-2', 'processed', '2026-06-02T10:00:00.000Z'),
      ('new_follower', 'fuf_a', 'fuf_b', 'fuf-3', 'processed', '2026-06-03T10:00:00.000Z')`,
  );

  assert.equal(
    await classifyRecord({
      record: {
        followerId: "fuf_a",
        followingId: "fuf_b",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 4b. Follow -> unfollow -> follow com user_follow ativo no SOCIAL e timestamp mais recente -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
     VALUES ('fuf_a', 'fuf_b', '2026-06-03T10:00:00.000Z')`,
  );

  assert.equal(
    await classifyRecord({
      record: {
        followerId: "fuf_a",
        followingId: "fuf_b",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );
});

test("5. Sequências combinadas — Follow -> unfollow sem evento posterior e todos os status (pending, processing, failed, processed)", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);

  // Follow -> unfollow sem evento posterior
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('new_follower', 'fu_a', 'fu_b', 'fu-1', 'processed', '2026-06-01T10:00:00.000Z'),
      ('unfollow',     'fu_a', 'fu_b', 'fu-2', 'processed', '2026-06-02T10:00:00.000Z')`,
  );

  assert.equal(
    await classifyRecord({
      record: {
        followerId: "fu_a",
        followingId: "fu_b",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_possible_unfollow",
  );

  // Todos os status de unfollow: pending, processing, failed, processed
  const statuses = ["pending", "processing", "failed", "processed"];
  for (let i = 0; i < statuses.length; i += 1) {
    const status = statuses[i];
    await socialPg.query(
      `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt")
       VALUES ('unfollow', $1, $2, $3, $4, '2026-06-05T10:00:00.000Z')`,
      [`st_f_${status}`, `st_t_${status}`, `st-dedup-${i}`, status],
    );
    assert.equal(
      await classifyRecord({
        record: {
          followerId: `st_f_${status}`,
          followingId: `st_t_${status}`,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
        socialClient,
      }),
      "blocked_possible_unfollow",
    );
  }
});

test("6. Sequências combinadas — Cancelamento de solicitação -> nova solicitação e user_follow_request (pending / rejected)", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);

  // 6a. Cancelamento de solicitação -> nova solicitação (apenas na outbox) -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('follow_request', 'cr_a', 'cr_b', 'cr-1', 'processed', '2026-06-01T10:00:00.000Z'),
      ('cancel_request', 'cr_a', 'cr_b', 'cr-2', 'processed', '2026-06-02T10:00:00.000Z'),
      ('follow_request', 'cr_a', 'cr_b', 'cr-3', 'pending',   '2026-06-03T10:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "cr_a",
        followingId: "cr_b",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 6b. Solicitação pendente ativa em user_follow_request -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
     VALUES ('req_pend', 'target_pend', 'pending')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "req_pend",
        followingId: "target_pend",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 6c. user_follow_request com status 'rejected' -> blocked_possible_unfollow
  await socialPg.query(
    `INSERT INTO "user_follow_request" ("requesterId", "targetId", "status")
     VALUES ('req_rej', 'target_rej', 'rejected')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "req_rej",
        followingId: "target_rej",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_possible_unfollow",
  );
});

test("7. Sequências combinadas — Follow request -> follow accept sem user_follow e follow_request_rejected (direção invertida)", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);

  // 7a. follow_request (requester -> owner) + follow_accept (actorId=owner, targetUserId=requester) sem linha em user_follow -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('follow_request', 'req_acc', 'owner_acc', 'fa-1', 'processed', '2026-06-01T10:00:00.000Z'),
      ('follow_accept',  'owner_acc', 'req_acc', 'fa-2', 'processed', '2026-06-02T10:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "req_acc",
        followingId: "owner_acc",
        createdAt: "2026-06-02T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 7b. follow_request_rejected (actorId=owner, targetUserId=requester) -> blocked_possible_unfollow
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('follow_request',          'req_r2', 'owner_r2', 'frj-1', 'processed', '2026-06-01T10:00:00.000Z'),
      ('follow_request_rejected', 'owner_r2', 'req_r2', 'frj-2', 'processed', '2026-06-02T10:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "req_r2",
        followingId: "owner_r2",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_possible_unfollow",
  );
});

test("8. Sequências combinadas — Eventos fora de ordem, repetidos, empates de timestamp e timestamps divergentes", async () => {
  const socialPg = await createSocialPglite();
  const socialClient = wrapDirectClient(socialPg);

  // 8a. Eventos positivos e negativos fora de ordem (unfollow com timestamp anterior ao new_follower)
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('new_follower', 'ooo_a', 'ooo_b', 'ooo-1', 'processed', '2026-06-05T10:00:00.000Z'),
      ('unfollow',     'ooo_a', 'ooo_b', 'ooo-2', 'processed', '2026-06-04T10:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "ooo_a",
        followingId: "ooo_b",
        createdAt: "2026-06-04T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 8b. Eventos negativos repetidos -> blocked_possible_unfollow
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('unfollow', 'rep_a', 'rep_b', 'rep-1', 'processed', '2026-06-02T10:00:00.000Z'),
      ('unfollow', 'rep_a', 'rep_b', 'rep-2', 'failed',    '2026-06-03T10:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "rep_a",
        followingId: "rep_b",
        createdAt: "2026-06-01T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_possible_unfollow",
  );

  // 8c. Eventos positivos repetidos sem user_follow no SOCIAL -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('new_follower', 'repp_a', 'repp_b', 'repp-1', 'processed', '2026-06-02T10:00:00.000Z'),
      ('new_follower', 'repp_a', 'repp_b', 'repp-2', 'processed', '2026-06-03T10:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "repp_a",
        followingId: "repp_b",
        createdAt: "2026-06-02T10:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 8d. Empate de timestamp entre relacionamento do CORE e evento unfollow -> blocked_possible_unfollow
  const tieTs = "2026-06-10T12:00:00.000Z";
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt")
     VALUES ('unfollow', 'tie_a', 'tie_b', 'tie-1', 'processed', $1)`,
    [tieTs],
  );
  assert.equal(
    await classifyRecord({
      record: { followerId: "tie_a", followingId: "tie_b", createdAt: tieTs },
      socialClient,
    }),
    "blocked_possible_unfollow",
  );

  // 8e. Empate de timestamp entre evento positivo e negativo na mesma outbox -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('unfollow',     'tie2_a', 'tie2_b', 'tie2-1', 'processed', $1),
      ('new_follower', 'tie2_a', 'tie2_b', 'tie2-2', 'processed', $1)`,
    [tieTs],
  );
  assert.equal(
    await classifyRecord({
      record: { followerId: "tie2_a", followingId: "tie2_b", createdAt: tieTs },
      socialClient,
    }),
    "blocked_conflict",
  );

  // 8f. Eventos com timestamps divergentes (evento positivo posterior ao follow no CORE sem user_follow no SOCIAL) -> blocked_conflict
  await socialPg.query(
    `INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt")
     VALUES ('new_follower', 'div_a', 'div_b', 'div-1', 'processed', '2026-06-15T12:00:00.000Z')`,
  );
  assert.equal(
    await classifyRecord({
      record: {
        followerId: "div_a",
        followingId: "div_b",
        createdAt: "2026-06-10T12:00:00.000Z",
      },
      socialClient,
    }),
    "blocked_conflict",
  );
});

test("9. Barreira Operacional — CUTOVER_WRITE_LOCK com URLs válidas, ambas as flags, tipos inválidos e argumentos contraditórios", async () => {
  const corePg = await createCorePglite();
  const socialPg = await createSocialPglite();
  const { poolFactory, tracker } = createTrackedPoolFactory({ corePg, socialPg });

  assert.equal(CUTOVER_WRITE_LOCK.locked, true);

  await assert.rejects(
    async () => {
      await runBackfill({
        coreUrl: VALID_CORE_URL,
        socialUrl: VALID_SOCIAL_URL,
        execute: true,
        env: {},
        logger: SILENT_LOGGER,
        poolFactory,
      });
    },
    (err) => err instanceof BackfillSecurityError && /BLOQUEIO DE SEGURANÇA/.test(err.message),
  );
  assert.equal(tracker.createdPools.length, 0);

  await assert.rejects(
    async () => {
      await runBackfill({
        coreUrl: VALID_CORE_URL,
        socialUrl: VALID_SOCIAL_URL,
        execute: true,
        env: {
          SOCIAL_BACKFILL_EXECUTE: "true",
          SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION: "CONFIRMED",
        },
        logger: SILENT_LOGGER,
        poolFactory,
      });
    },
    (err) => err instanceof BackfillSecurityError && /BLOQUEIO FORMAL DE CUTOVER/.test(err.message),
  );
  assert.equal(tracker.createdPools.length, 0);

  for (const invalidExecute of ["false", "true", 1, 0, null, {}]) {
    assert.throws(
      () => validateOperationalBarrier({ execute: invalidExecute, env: {} }),
      (err) => err instanceof BackfillSecurityError && /exclusivamente boolean/.test(err.message),
    );
  }

  for (const badEnv of ["", "1", "yes", "TRUE", "FALSE"]) {
    assert.throws(
      () => validateOperationalBarrier({ env: { SOCIAL_BACKFILL_EXECUTE: badEnv } }),
      (err) => err instanceof BackfillSecurityError && /SOCIAL_BACKFILL_EXECUTE/.test(err.message),
    );
  }

  assert.throws(
    () =>
      validateOperationalBarrier({
        execute: false,
        env: { SOCIAL_BACKFILL_EXECUTE: "true" },
      }),
    /contraditórios/,
  );
  assert.throws(
    () =>
      validateOperationalBarrier({
        execute: true,
        env: { SOCIAL_BACKFILL_EXECUTE: "false" },
      }),
    /contraditórios/,
  );
  assert.throws(
    () =>
      validateOperationalBarrier({
        execute: false,
        env: { SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION: "CONFIRMED" },
      }),
    /contraditória/,
  );
  assert.throws(
    () =>
      validateOperationalBarrier({
        execute: true,
        cliDryRun: true,
        env: {},
      }),
    /contraditórios/,
  );
  assert.throws(() => parseCliArgs(["--execute=maybe"]), BackfillSecurityError);
  assert.throws(() => parseCliArgs(["--unknown-flag"]), BackfillConfigurationError);
});

test("10. Isolamento, Falhas de Infraestrutura, Liberação de Recursos, Paginação e Dry-Run READ ONLY", async () => {
  for (const badUrl of ["", "   ", "\t\n", null, undefined]) {
    assert.throws(
      () => validateDatabaseConnections({ coreUrl: badUrl, socialUrl: VALID_SOCIAL_URL }),
      BackfillConfigurationError,
    );
    assert.throws(
      () => validateDatabaseConnections({ coreUrl: VALID_CORE_URL, socialUrl: badUrl }),
      BackfillConfigurationError,
    );
  }

  assert.throws(
    () => validateDatabaseConnections({ coreUrl: VALID_CORE_URL, socialUrl: VALID_CORE_URL }),
    /não podem ser idênticas/,
  );
  assert.throws(
    () =>
      validateDatabaseConnections({
        coreUrl: "postgresql://user1:pw1@shared.neon.tech:5432/neondb",
        socialUrl: "postgresql://user2:pw2@shared.neon.tech/neondb",
      }),
    /mesmo host, porta e banco/,
  );

  await assert.rejects(
    async () => {
      await runBackfill({ env: { DATABASE_URL: VALID_CORE_URL }, logger: SILENT_LOGGER });
    },
    (err) => err instanceof BackfillConfigurationError && /DATABASE_URL_SOCIAL/.test(err.message),
  );
  await assert.rejects(
    async () => {
      await runBackfill({ env: { DATABASE_URL_SOCIAL: VALID_SOCIAL_URL }, logger: SILENT_LOGGER });
    },
    (err) => err instanceof BackfillConfigurationError && /DATABASE_URL \(CORE\)/.test(err.message),
  );

  const corePg = await createCorePglite();
  const socialPg = await createSocialPglite();

  // Falha parcial: SOCIAL falha após CORE conectar -> libera cliente CORE e encerra ambos pools
  const partialFail = createTrackedPoolFactory({
    corePg,
    socialPg,
    failSocialConnect: true,
  });
  await assert.rejects(
    async () => {
      await runBackfill({
        coreUrl: VALID_CORE_URL,
        socialUrl: VALID_SOCIAL_URL,
        logger: SILENT_LOGGER,
        poolFactory: partialFail.poolFactory,
      });
    },
    (err) =>
      err instanceof BackfillInfrastructureError && !err.message.includes("secret_social"),
  );
  assert.equal(partialFail.tracker.acquiredClients, 1);
  assert.equal(partialFail.tracker.releasedClients, 1);
  assert.equal(partialFail.tracker.endedPools, 2);

  // Dry-Run completo com paginação, BEGIN READ ONLY e retomada por cursor
  await corePg.exec(`
    INSERT INTO "user_follow" ("followerId", "followingId", "createdAt") VALUES
      ('u1', 'u2', '2026-06-02T10:00:00.000Z'),
      ('u3', 'u4', '2026-06-03T10:00:00.000Z'),
      ('u5', 'u5', '2026-06-04T10:00:00.000Z'),
      ('u6', 'u7', '2026-06-05T10:00:00.000Z'),
      ('u8', 'u9', '2026-06-06T10:00:00.000Z');
  `);
  await socialPg.exec(`
    INSERT INTO "user_follow" ("followerId", "followingId", "createdAt") VALUES
      ('u1', 'u2', '2026-06-02T10:00:00.000Z'),
      ('u3', 'u4', '2026-06-03T11:00:00.000Z');
    INSERT INTO "social_outbox_events" ("eventType", "actorId", "targetUserId", "dedupKey", "status", "createdAt") VALUES
      ('unfollow', 'u6', 'u7', 'unf-6-7', 'processed', '2026-06-05T12:00:00.000Z');
  `);

  const { poolFactory, tracker } = createTrackedPoolFactory({ corePg, socialPg });
  const runResult = await runBackfill({
    env: { DATABASE_URL: VALID_CORE_URL, DATABASE_URL_SOCIAL: VALID_SOCIAL_URL },
    batchSize: 2,
    logger: SILENT_LOGGER,
    poolFactory,
  });

  assert.equal(runResult.success, true);
  assert.equal(runResult.mode, "dry-run");
  assert.equal(runResult.readOnly, true);
  assert.equal(runResult.authoritativeOutboxCoverage, false);
  assert.equal(runResult.stats.total, 5);
  assert.equal(runResult.stats.batches, 3);
  assert.equal(runResult.stats.already_present, 1);
  assert.equal(runResult.stats.blocked_conflict, 1);
  assert.equal(runResult.stats.invalid_source_record, 1);
  assert.equal(runResult.stats.blocked_possible_unfollow, 2);
  assert.equal(runResult.stats.safe_to_insert, 0);
  assert.equal(tracker.poolUrlsByRole.core, VALID_CORE_URL);
  assert.equal(tracker.poolUrlsByRole.social, VALID_SOCIAL_URL);
  assert.equal(tracker.queriesByRole.core[0].text, "BEGIN READ ONLY");
  assert.equal(tracker.queriesByRole.social[0].text, "BEGIN READ ONLY");
  assert.equal(tracker.releasedClients, 2);
  assert.equal(tracker.endedPools, 2);

  // Retomada com cursor
  const resumed = await runBackfill({
    coreUrl: VALID_CORE_URL,
    socialUrl: VALID_SOCIAL_URL,
    batchSize: 2,
    cursor: {
      createdAt: "2026-06-03T10:00:00.000Z",
      followerId: "u3",
      followingId: "u4",
    },
    logger: SILENT_LOGGER,
    poolFactory,
  });
  assert.equal(resumed.stats.total, 3);
  assert.equal(resumed.stats.safe_to_insert, 0);

  // Falha de consulta no SOCIAL propaga BackfillInfrastructureError sem mascarar como blocked_conflict
  const queryFail = createTrackedPoolFactory({
    corePg,
    socialPg,
    onQuery: async ({ role, text }) => {
      if (role === "social" && text.includes('"user_follow"')) {
        throw new Error(`Query timeout ${VALID_SOCIAL_URL}`);
      }
      return undefined;
    },
  });
  await assert.rejects(
    async () => {
      await runBackfill({
        coreUrl: VALID_CORE_URL,
        socialUrl: VALID_SOCIAL_URL,
        logger: SILENT_LOGGER,
        poolFactory: queryFail.poolFactory,
      });
    },
    (err) => err instanceof BackfillInfrastructureError && !err.message.includes("secret_social"),
  );
  assert.equal(queryFail.tracker.releasedClients, 2);
  assert.equal(queryFail.tracker.endedPools, 2);

  const sanitized = sanitizeErrorMessage(
    `Erro ${VALID_CORE_URL} Bearer secret_tok`,
    [VALID_CORE_URL],
  );
  assert.ok(!sanitized.includes("secret_core"));
  assert.ok(!sanitized.includes("secret_tok"));
});
