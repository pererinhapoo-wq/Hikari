import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteTsConfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [
    viteTsConfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart(),
    cloudflareTest({
      main: "./tests/cloudflare-auth-request-context/worker.ts",
      miniflare: {
        compatibilityDate: "2026-09-20",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          NODE_ENV: "test",
          VITE_AUTH_ENABLED: "false",
          // Prevent db.ts from eagerly bootstrapping its unused PGLite fallback.
          // Auth requests in this suite use only the explicit Hyperdrive test binding.
          DATABASE_URL:
            "postgres://unused:unused@127.0.0.1:1/hikari_unused",
          DATABASE_URL_CORE_2:
            "postgres://postgres:postgres@127.0.0.1:5432/hikari_auth_test",
        },
        hyperdrives: {
          HIKARI_AUTH_TEST_DB:
            "postgres://postgres:postgres@127.0.0.1:5432/hikari_auth_test",
        },
      },
    }),
  ],
  test: {
    include: ["tests/cloudflare-auth-request-context/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
