import type { TurnResult } from "./contracts.ts";
import { HarnessError } from "./errors.ts";

/** How a turn ended that did not end by itself, in the words that the user reads. */

export type StopReason = "user" | "silent" | "too_long" | "shutdown" | "unsaved" | "left";

export const unsaved: TurnResult = {
  status: "failed",
  code: "harness",
  message:
    "The conversation could not be saved. Check product history before retrying any changes.",
};

export function stopResult(reason: StopReason | undefined): TurnResult | undefined {
  switch (reason) {
    case undefined:
      return undefined;
    case "user":
      return { status: "interrupted" };
    case "silent":
      return { status: "failed", code: "timeout", message: "The harness stopped responding." };
    case "too_long":
      return {
        status: "failed",
        code: "timeout",
        message: "The turn took too long and was stopped.",
      };
    case "shutdown":
      return {
        status: "failed",
        code: "harness",
        message: "The server restarted during this turn.",
      };
    case "unsaved":
      return unsaved;
    case "left":
      return {
        status: "failed",
        code: "harness",
        message: "It was stopped, because its owner may no longer use this conversation.",
      };
  }
}

export function failure(error: unknown): TurnResult {
  if (error instanceof HarnessError) {
    return { status: "failed", code: "harness", message: error.message };
  }
  console.error("harness failure", error);
  return {
    status: "failed",
    code: "harness",
    message: "The harness stopped unexpectedly. Try again.",
  };
}
