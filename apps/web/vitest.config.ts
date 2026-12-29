import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  test: {
    environment: "jsdom",
    globals: false,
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