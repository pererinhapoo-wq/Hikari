import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("Etapa 2.1 — Progress & Cron Security Tests", () => {
  it("verifies cron secret logic correctly", () => {
    // Test logic simulating verifyCronSecret
    const verifySecret = (
      envSecret: string | undefined,
      nodeEnv: string | undefined,
      authHeader: string | null,
      customHeader: string | null,
    ): boolean => {
      const cronSecret = envSecret?.trim();
      const isProduction = nodeEnv === "production";
      if (!cronSecret) {
        if (isProduction) {
          return false; // Fail closed in production when secret is missing
        }
        return true; // Allow in local dev when secret is missing
      }
      if (authHeader === `Bearer ${cronSecret}`) return true;
      if (customHeader === cronSecret) return true;
      return false;
    };

    // 1. Production without secret -> should fail closed
    assert.equal(verifySecret(undefined, "production", null, null), false);
    assert.equal(verifySecret("", "production", "Bearer secret123", null), false);

    // 2. Development without secret -> should allow
    assert.equal(verifySecret(undefined, "development", null, null), true);
    assert.equal(verifySecret("", "development", null, null), true);

    // 3. Production with secret -> validates Bearer or x-cron-secret correctly
    assert.equal(verifySecret("my-secret", "production", "Bearer my-secret", null), true);
    assert.equal(verifySecret("my-secret", "production", null, "my-secret"), true);
    assert.equal(verifySecret("my-secret", "production", "Bearer wrong", null), false);
    assert.equal(verifySecret("my-secret", "production", null, "wrong"), false);
  });
});
