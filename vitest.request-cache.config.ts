import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/lib/request-scoped-promise-cache.test.ts"],
  },
});
