import assert from "node:assert/strict";
import test from "node:test";
import { assertLegacyRealExecutionDisabled } from "../src/lib/kitsu-import/legacy-execution-guard";

test("legacy dry-run remains available", () => {
  assert.doesNotThrow(() => assertLegacyRealExecutionDisabled("replace-turso-content", false));
  assert.doesNotThrow(() => assertLegacyRealExecutionDisabled("import-kitsu-four-db", false));
});

test("legacy replacement execution is always blocked", () => {
  assert.throws(
    () => assertLegacyRealExecutionDisabled("replace-turso-content", true),
    /Execução real bloqueada.*replace-turso-content/,
  );
  assert.throws(
    () => assertLegacyRealExecutionDisabled("import-kitsu-four-db", true),
    /Execução real bloqueada.*import-kitsu-four-db/,
  );
});
