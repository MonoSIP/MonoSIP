import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    // Test harness files (db-setup, reset-bans, jobs-harness) are not product code.
    coverage: { exclude: ["src/test/**", "src/**/*.test.ts"] },
    include: ["src/**/*.int.test.ts"],
    setupFiles: ["src/test/db-setup.ts", "src/test/reset-bans.ts"],
    // Integration tests share one Postgres schema; never run them concurrently.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});