/** What the adapters share about wording. How a turn behaves belongs in the engine. */
import type { TurnOutcome } from "@levanify/harness-core/effect";

/** How we introduce ourselves to a program that asks. */
export const client = { name: "agent-harness-sdk", version: "0.6.0" };

export const noServer = (name: string) =>
  `Could not connect to "${name}". Its tools are missing in this turn.`;

/** The process is gone. */
export const crashed = (harness: string): TurnOutcome => ({
  result: {
    status: "failed",
    code: "harness",
    message: `${harness} stopped unexpectedly. Try again.`,
  },
  usage: null,
});
