import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BACKFILL_CONFIRMATION,
  buildBackfillPlan,
  validateConnections,
} from "./backfill-social-block-fences.mjs";

describe("Backfill CORE user_block -> SOCIAL social_block_fences", () => {
  it("validates two distinct PostgreSQL destinations", () => {
    const result = validateConnections({
      coreUrl: "postgresql://core-user:secret@core.example.com/hikari",
      socialUrl: "postgresql://social-user:secret@social.example.com/hikari_social",
    });
    assert.equal(result.core.host, "core.example.com");
    assert.equal(result.social.host, "social.example.com");
  });

  it("rejects CORE and SOCIAL URLs that resolve to the same database", () => {
    assert.throws(
      () =>
        validateConnections({
          coreUrl: "postgresql://core-user:one@db.example.com/hikari",
          socialUrl: "postgresql://social-user:two@db.example.com:5432/hikari",
        }),
      /mesmo host, porta e banco/,
    );
  });

  it("reconciles active and inactive CORE pairs without resurrecting unblocked pairs", () => {
    const plan = buildBackfillPlan(
      [
        { blockerId: "a", blockedId: "b", active: true, generation: "1", outboxGeneration: "4" },
        { blockerId: "c", blockedId: "d", active: true, generation: "2", outboxGeneration: "0" },
        { blockerId: "e", blockedId: "f", active: true, generation: "3", outboxGeneration: "0" },
        { blockerId: "g", blockedId: "h", active: true, generation: "2", outboxGeneration: "0" },
        { blockerId: "i", blockedId: "j", active: false, generation: "4", outboxGeneration: "0" },
        { blockerId: "k", blockedId: "l", active: false, generation: "2", outboxGeneration: "0" },
        { blockerId: "m", blockedId: "n", active: false, generation: "6", outboxGeneration: "0" },
        { blockerId: "o", blockedId: "p", active: false, generation: "2", outboxGeneration: "0" },
      ],
      [
        { blockerId: "c", blockedId: "d", lastProcessedGeneration: "8", active: false },
        { blockerId: "e", blockedId: "f", lastProcessedGeneration: "2", active: true },
        { blockerId: "g", blockedId: "h", lastProcessedGeneration: "5", active: true },
        { blockerId: "k", blockedId: "l", lastProcessedGeneration: "5", active: true },
        { blockerId: "m", blockedId: "n", lastProcessedGeneration: "2", active: false },
        { blockerId: "o", blockedId: "p", lastProcessedGeneration: "3", active: false },
        { blockerId: "unrelated", blockedId: "pair", lastProcessedGeneration: "3", active: true },
      ],
    );

    assert.deepEqual(
      plan.actions.map((action) => [action.blockerId, action.action, action.generation, action.active]),
      [
        ["a", "insert_active", 4, true],
        ["c", "reactivate", 8, true],
        ["e", "advance_generation_active", 3, true],
        ["g", "already_active", 5, true],
        ["i", "insert_inactive", 4, false],
        ["k", "deactivate", 5, false],
        ["m", "advance_generation_inactive", 6, false],
        ["o", "already_inactive", 3, false],
      ],
    );
    assert.equal(plan.sourcePairCount, 8);
    assert.equal(plan.activeCoreBlocks, 4);
    assert.equal(plan.inactiveCorePairs, 4);
    assert.equal(plan.insertActive, 1);
    assert.equal(plan.insertInactive, 1);
    assert.equal(plan.reactivate, 1);
    assert.equal(plan.deactivate, 1);
    assert.equal(plan.advanceGenerationActive, 1);
    assert.equal(plan.advanceGenerationInactive, 1);
    assert.equal(plan.alreadyActive, 1);
    assert.equal(plan.alreadyInactive, 1);
  });

  it("reports active SOCIAL fences with no source pair instead of guessing their state", () => {
    const plan = buildBackfillPlan(
      [{ blockerId: "a", blockedId: "b", active: true, generation: "1" }],
      [
        { blockerId: "a", blockedId: "b", lastProcessedGeneration: "1", active: true },
        { blockerId: "orphan", blockedId: "pair", lastProcessedGeneration: "7", active: true },
      ],
    );
    assert.equal(plan.orphanedActiveFences, 1);
  });

  it("fails closed on invalid or duplicate source pairs", () => {
    assert.throws(
      () => buildBackfillPlan([{ blockerId: "a", blockedId: "a" }], []),
      /par de bloqueio inválido/,
    );
    assert.throws(
      () =>
        buildBackfillPlan(
          [
            { blockerId: "a", blockedId: "b" },
            { blockerId: "a", blockedId: "b" },
          ],
          [],
        ),
      /bloqueio duplicado no CORE/,
    );
  });

  it("uses a unique explicit confirmation token for the apply mode", () => {
    assert.equal(BACKFILL_CONFIRMATION, "BACKFILL_SOCIAL_BLOCK_FENCES");
  });
});
