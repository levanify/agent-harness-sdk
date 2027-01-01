import type { TurnResult } from "./contracts.ts";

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

/** Nobody outside is told more about a mistake. */
export const broken: TurnResult = {
  status: "failed",
  code: "harness",
  message: "The harness stopped unexpectedly. Try again.",
};

/** The names of an error and of what caused it. Messages can hold what a person wrote. */
export function kindOf(error: unknown, deep = 0): string {
  if (typeof error !== "object" || error === null) return `a ${typeof error} that was thrown`;
  const { _tag, name, part, code, cause }: { [key in Said]?: unknown } = error;
  const words = [[_tag, name].find(isWord) ?? "Error", part, code].filter(isWord);
  const kind = words.join(" ");
  return cause === undefined || deep > 4 ? kind : `${kind}, because of ${kindOf(cause, deep + 1)}`;
}
type Said = "_tag" | "name" | "part" | "code" | "cause";
/** A word of a program, and not of a person. */
const isWord = (value: unknown) =>
  typeof value === "number" || (typeof value === "string" && /^[\w$.-]{1,60}$/.test(value));
