import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  test: {
    environment: "jsdom",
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
    setupFiles: ["src/test/setup.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Long user-event flows (full create forms) exceed 5s when the whole
    // suite runs in parallel with coverage on.
    testTimeout: 20_000,
    // Test harness/helpers are not product code.
    coverage: {
      exclude: ["src/test/**", "src/**/*.test.*", "src/**/*.test-utils.tsx", "src/**/*.helpers.tsx"],
    },
  },
});