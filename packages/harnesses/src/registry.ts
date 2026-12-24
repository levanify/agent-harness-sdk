import { existsSync } from "node:fs";
import type { Harness, HarnessId } from "@levanify/harness-core";
import { antigravityHarness } from "./antigravity.ts";
import { defaultAntigravityBinary } from "./antigravity-binary.ts";
import { claudeHarness } from "./claude.ts";
import { codexHarness } from "./codex.ts";

/** `isolated`: a sandbox is already around the process, and its own cannot start inside. */
type Entry = { create(options: { isolated: boolean }): Harness; installed(): boolean };

/** Every harness. The server and the sandbox read this, so a new one is added here and nowhere else. */
export const harnesses: Record<HarnessId, Entry> = {
  claude: { create: claudeHarness, installed: () => true },
  codex: { create: codexHarness, installed: () => true },
  // Google's licence does not let us bring the program along.
  antigravity: {
    create: antigravityHarness,
    installed: () => existsSync(defaultAntigravityBinary),
  },
};

/** What this machine can run. */
export const localHarnesses = (): Harness[] =>
  Object.values(harnesses)
    .filter(({ installed }) => installed())
    .map(({ create }) => create({ isolated: false }));
