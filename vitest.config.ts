import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    // Need Docker and the image from `pnpm build-sandbox`. Run them with `pnpm test:sandbox`.
    exclude: process.env.HARNESS_TEST_SANDBOX ? [] : ["packages/harnesses/test/sandbox/**"],
    // The adapters' tests start real harness programs.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
