import type { Readable, Writable } from "node:stream";
import type { PartFailed } from "@levanify/harness-core/effect";
import type { Effect, Scope } from "effect";

/**
 * Anywhere that can run the worker image and keep its stdin and stdout open: Docker here, a hosted
 * sandbox elsewhere. It needs no network, and never holds a real key.
 */
export interface Sandbox {
  /** Starts the worker with these two folders, as `Folders` named them, and nothing else. All of it ends with the scope. */
  readonly start: (folders: {
    workspace: string;
    home: string;
  }) => Effect.Effect<SandboxProcess, PartFailed, Scope.Scope>;
}

export type SandboxProcess = {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Where the folders are, seen from inside. */
  readonly workspace: string;
  readonly home: string;
};
