import { defineConfig } from "vitest/config";

const { HARNESS_TEST_SANDBOX, HARNESS_TEST_KEYCHAIN } = process.env;
const inDocker = "packages/harnesses/test/sandbox/**";
/**
 * These start the labs' own programs on this machine. On a Mac those may look into the keychain of
 * whoever runs the tests, and a window asks them for it. So there they run only when told to:
 * `pnpm test:sandbox` tests the same programs in Docker, which cannot reach a keychain.
 */
const programs = ["agy", "antigravity", "claude", "codex", "handoff", "live", "siblings"].map(
  (name) => `packages/harnesses/test/${name}.test.ts`,
);
const leaveOut = process.platform === "darwin" && !HARNESS_TEST_KEYCHAIN;
if (leaveOut && !HARNESS_TEST_SANDBOX)
  console.log("Leaving out the real harness programs. Test them with `pnpm test:sandbox`.");

export default defineConfig({
  test: {
    include: ["{packages,examples}/*/test/**/*.test.ts"],
    exclude: [...(HARNESS_TEST_SANDBOX ? [] : [inDocker]), ...(leaveOut ? programs : [])],
    // The adapters' tests start real harness programs.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
