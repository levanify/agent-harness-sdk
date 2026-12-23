import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    // The adapters' tests start real harness programs.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
