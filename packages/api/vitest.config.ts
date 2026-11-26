import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      INTEGRATIONS_ENCRYPTION_KEY: "test-only-integrations-key",
      BETTER_AUTH_SECRET: "test-secret-at-least-32-characters-long",
      BETTER_AUTH_URL: "http://localhost:3000",
    },
    // Shared Postgres from @flowless/db: one container per run, a cloned database per file.
    globalSetup: [fileURLToPath(import.meta.resolve("@flowless/db/vitest-setup"))],
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
