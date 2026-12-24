import { homedir } from "node:os";
import { join } from "node:path";

/** Alone in this file so that the sandbox's image downloads it again only when this changes. */
export const ANTIGRAVITY_VERSION = "0.1.24";
export const defaultAntigravityBinary =
  process.env.ANTIGRAVITY_BINARY ??
  join(homedir(), ".cache/agent-harness", `localharness-${ANTIGRAVITY_VERSION}`);
