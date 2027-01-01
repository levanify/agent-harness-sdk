import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Folders, PartFailed } from "@levanify/harness-core/effect";
import { Effect } from "effect";

const failed = (cause: unknown) => new PartFailed({ part: "files", cause });

/** `<root>/<conversation>/workspace`, and a private home beside it for each harness. */
export function makeLocalFolders(root: string): Folders["Service"] {
  const folderOf = (conversationId: string) =>
    /^[\w-]+$/.test(conversationId)
      ? Effect.succeed(join(resolve(root), conversationId))
      : Effect.fail(failed("Not a conversation id."));
  return {
    open: Effect.fnUntraced(function* (conversationId, harness) {
      const folder = yield* folderOf(conversationId);
      const [workspace, home] = [join(folder, "workspace"), join(folder, harness)];
      for (const path of [workspace, home])
        yield* Effect.tryPromise({
          try: () => mkdir(path, { recursive: true, mode: 0o700 }),
          catch: failed,
        });
      return { workspace, home };
    }),
    remove: (conversationId) =>
      Effect.flatMap(folderOf(conversationId), (folder) =>
        Effect.tryPromise({
          try: () => rm(folder, { recursive: true, force: true }),
          catch: failed,
        }),
      ),
  };
}
