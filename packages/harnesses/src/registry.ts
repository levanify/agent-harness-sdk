/** Every harness. The server and the sandbox read this, so a new one is added here and nowhere else. */
import { existsSync } from "node:fs";
import type { Harness, HarnessId } from "@levanify/harness-core/effect";
import { Effect } from "effect";
import { makeAntigravity } from "./antigravity.ts";
import { makeClaude } from "./claude.ts";
import { makeCodex } from "./codex.ts";
import { antigravityBinary } from "./settings.ts";

/** `isolated`: a sandbox is already around the process, and its own cannot start inside. */
type Entry = { create(options: { isolated: boolean }): Harness };

export const harnesses: Record<HarnessId, Entry> = {
  claude: { create: makeClaude },
  codex: { create: makeCodex },
  antigravity: { create: makeAntigravity },
};

/** What this machine can run. Google's licence does not let us bring its program along. */
export const harnessesHere = Effect.map(antigravityBinary, (binary) =>
  Object.entries(harnesses)
    .filter(([id]) => id !== "antigravity" || existsSync(binary))
    .map(([, { create }]) => create({ isolated: false })),
);
