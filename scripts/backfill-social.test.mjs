import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { classifyRecord, runBackfill } from "./backfill-social.mjs";

test("Backfill Tests & Safety Barriers", async (t) => {
  const socialPg = new PGlite();
  await socialPg.exec(`
    CREATE TABLE "user_follow" (
      "followerId" TEXT NOT NULL,
      "followingId" TEXT NOT NULL,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("followerId", "followingId")
    );

    CREATE TABLE "social_outbox_events" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "eventType" TEXT NOT NULL,
      "actorId" TEXT NOT NULL,
      "targetUserId" TEXT NOT NULL,
      "dedupKey" TEXT NOT NULL UNIQUE,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const socialClient = {
    query: async (text, params = []) => {
      const res = await socialPg.query(text, params);
      return { rows: res.rows };
    },
  };

  await t.test("1. Classify record as safe_to_insert when destination is empty", async () => {
    const classification = await classifyRecord({
      record: {
        followerId: "user_a",
        followingId: "user_b",
        createdAt: new Date().toISOString(),
      },
      socialClient: socialClient,
    });
    assert.equal(classification, "safe_to_insert");
  });

  await t.test("2. Classify record as already_present when exact match exists", async () => {
    const time = new Date().toISOString();
    await socialPg.query(
      `INSERT INTO "user_follow" ("followerId", "followingId", "createdAt") VALUES ('user_a', 'user_b', $1)`,
      [time]
    );

    const classification = await classifyRecord({
      record: {
        followerId: "user_a",
        followingId: "user_b",
        createdAt: time,
      },
      socialClient: socialClient,
    });
    assert.equal(classification, "already_present");
  });

  await t.test("3. Classify record as invalid_source_record on self-follow or null ids", async () => {
    const classificationSelf = await classifyRecord({
      record: {
        followerId: "user_a",
        followingId: "user_a",
        createdAt: new Date().toISOString(),
      },
      socialClient: socialClient,
    });
    assert.equal(classificationSelf, "invalid_source_record");

    const classificationNull = await classifyRecord({
      record: {
        followerId: "",
        followingId: "user_b",
        createdAt: new Date().toISOString(),
      },
      socialClient: socialClient,
    });
    assert.equal(classificationNull, "invalid_source_record");
  });

  await t.test("4. Run backfill rejects execution when execute=true without operational authorization", async () => {
    // Valida que a validação de execute ocorre ANTES de tentar conectar ao pool
    await assert.rejects(
      async () => {
        await runBackfill({
          coreUrl: "",
          socialUrl: "",
          execute: true,
          logger: { log: () => {} },
        });
      },
      /BLOQUEIO/
    );
  });

  await t.test("5. Run backfill rejects execution when variables are missing", async () => {
    await assert.rejects(
      async () => {
        await runBackfill({
          coreUrl: "",
          socialUrl: "",
          logger: { log: () => {} },
        });
      },
      /BLOQUEIO/
    );
  });
});
