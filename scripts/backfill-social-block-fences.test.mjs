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

  it("plans insert, reactivation, generation advancement and already-active cases", () => {
    const plan = buildBackfillPlan(
      [
        { blockerId: "a", blockedId: "b", generation: "1", outboxGeneration: "4" },
        { blockerId: "c", blockedId: "d", generation: "2", outboxGeneration: "0" },
        { blockerId: "e", blockedId: "f", generation: "1", outboxGeneration: "0" },
        { blockerId: "g", blockedId: "h", generation: "2", outboxGeneration: "0" },
      ],
      [
        { blockerId: "c", blockedId: "d", lastProcessedGeneration: "8", active: false },
        { blockerId: "e", blockedId: "f", lastProcessedGeneration: "2", active: true },
        { blockerId: "g", blockedId: "h", lastProcessedGeneration: "5", active: true },
        { blockerId: "unrelated", blockedId: "pair", lastProcessedGeneration: "3", active: true },
      ],
    );

    assert.deepEqual(
      plan.actions.map((action) => [action.blockerId, action.action, action.generation]),
      [
        ["a", "insert", 4],
        ["c", "reactivate", 8],
        ["e", "advance_generation", 2],
        ["g", "already_active", 5],
      ],
    );
    assert.equal(plan.sourceCount, 4);
    assert.equal(plan.insert, 1);
    assert.equal(plan.reactivate, 1);
    assert.equal(plan.advanceGeneration, 1);
    assert.equal(plan.alreadyActive, 1);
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
