import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // DB-backed integration tests need a live Postgres + the db-setup file and
    // run via vitest.integration.config.ts instead.
    exclude: ["src/**/*.int.test.ts", "node_modules/**"],
    globals: false,
    // Local runs stay small so a full suite cannot exhaust a 16 GB workstation:
    // two workers, 2 GB heap each. CI keeps vitest's defaults; override locally
    // with VITEST_MAX_WORKERS.
    ...(process.env.CI
      ? {}
      : {
          maxWorkers: Number(process.env.VITEST_MAX_WORKERS ?? 2),
          minWorkers: 1,
          poolOptions: { forks: { execArgv: ["--max-old-space-size=2048"] } },
        }),
    // Test harness files (db-setup, reset-bans, jobs-harness) are not product code.
    coverage: { exclude: ["src/test/**", "src/**/*.test.ts"] },
  },
});
