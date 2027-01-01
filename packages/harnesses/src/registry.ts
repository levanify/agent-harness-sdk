import { existsSync } from "node:fs";
import { type Harness, type HarnessId, harnessFrom } from "@levanify/harness-core/effect";
import { Effect } from "effect";
import { antigravityHarness } from "./antigravity.ts";
import { claudeHarness } from "./claude.ts";
import { codexHarness } from "./codex.ts";
import { antigravityBinary } from "./settings.ts";

/** `isolated`: a sandbox is already around the process, and its own cannot start inside. */
type Entry = { create(options: { isolated: boolean }): Harness; installed(): boolean };

/** Every harness. The server and the sandbox read this, so a new one is added here and nowhere else. */
export const harnesses: Record<HarnessId, Entry> = {
  claude: { create: () => harnessFrom(claudeHarness()), installed: () => true },
  codex: { create: (options) => harnessFrom(codexHarness(options)), installed: () => true },
  // Google's licence does not let us bring the program along.
  antigravity: {
    create: (options) => harnessFrom(antigravityHarness(options)),
    installed: () => existsSync(Effect.runSync(antigravityBinary)),
  },
};

/** What this machine can run. */
export const harnessesHere = (): Harness[] =>
  Object.values(harnesses)
    .filter(({ installed }) => installed())
    .map(({ create }) => create({ isolated: false }));
