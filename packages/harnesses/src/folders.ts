import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Folders } from "@levanify/harness-core";

/** `<root>/<conversation>/workspace`, and a private home beside it for each harness. */
export function localFolders(root: string): Folders {
  const folder = (conversationId: string) => {
    if (!/^[\w-]+$/.test(conversationId)) throw new Error("Not a conversation id.");
    return join(resolve(root), conversationId);
  };
  return {
    async open(conversationId, harness) {
      const workspace = join(folder(conversationId), "workspace");
      const home = join(folder(conversationId), harness);
      for (const path of [workspace, home]) await mkdir(path, { recursive: true, mode: 0o700 });
      return { workspace, home };
    },
    remove: (conversationId) => rm(folder(conversationId), { recursive: true, force: true }),
  };
}
