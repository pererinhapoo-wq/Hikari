import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readTursoStagingConfig,
  getTursoStagingConfigStatus,
  maskTursoHostname,
  sanitizeTursoStagingErrorMessage,
} from "@/lib/turso-staging.server";

test("GitHub Actions Staging Validator & Guards: Missing Secrets", () => {
  const cfg = readTursoStagingConfig({});
  assert.equal(cfg.configured, false);
  assert.equal(cfg.reason, "missing_both");
  const status = getTursoStagingConfigStatus({});
  assert.equal(status.configured, false);
});

test("GitHub Actions Staging Validator & Guards: Hostname Safety Guard", () => {
  const unsafeUrl = "https://production-catalog.turso.io";
  const masked = maskTursoHostname(unsafeUrl);
  assert.equal(masked, "prod***rso.io");

  const parsed = new URL(unsafeUrl);
  const hostname = parsed.hostname.toLowerCase();
  const isStaging =
    hostname.includes("staging") ||
    hostname.includes("hikari-staging") ||
    hostname.includes("stg") ||
    hostname.includes("dev") ||
    hostname.includes("preview");
  assert.equal(isStaging, false);
});

test("GitHub Actions Staging Validator & Guards: Log Sanitization", () => {
  const secretUrl = "https://hikari-staging.aws-us-east-1.turso.io";
  const secretToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.supersecretstagingtoken";
  const rawMsg = `Connection failed to ${secretUrl} with token ${secretToken}`;
  const sanitized = sanitizeTursoStagingErrorMessage(new Error(rawMsg), {
    url: secretUrl,
    authToken: secretToken,
  });
  assert.ok(!sanitized.errorMessage.includes(secretUrl));
  assert.ok(!sanitized.errorMessage.includes(secretToken));
  assert.ok(sanitized.errorMessage.includes("[REDACTED]"));
});
