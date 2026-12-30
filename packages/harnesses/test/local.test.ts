import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessId } from "@levanify/harness-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dockerSandbox, localFolders, localHarnesses, sandboxed } from "../src/index.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harness-folders-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("gives each conversation folders of its own, for this user only, and keeps what is in them", async () => {
  const folders = localFolders(root);
  const [claude, codex, other] = [
    await folders.open("one", "claude"),
    await folders.open("one", "codex"),
    await folders.open("two", "claude"),
  ];
  expect(claude.workspace).toBe(codex.workspace);
  expect(
    new Set([claude.home, codex.home, other.home, claude.workspace, other.workspace]).size,
  ).toBe(5);
  for (const path of [claude.workspace, claude.home, codex.home, join(root, "one")])
    expect((await stat(path)).mode & 0o777, path).toBe(0o700);
  await writeFile(join(claude.workspace, "kept.txt"), "x");
  await folders.open("one", "claude");
  expect(await readdir(claude.workspace)).toEqual(["kept.txt"]);
  await folders.remove("one");
  expect(await readdir(root)).toEqual(["two"]);
  // Somebody may ask again after a crash.
  await folders.remove("one");
});

it.each(["..", "../two", "a/b", "", "/etc", "a\0b", "."])(
  "opens and removes nothing for %j, which is no conversation",
  async (id) => {
    const folders = localFolders(join(root, "in"));
    await writeFile(join(root, "outside.txt"), "x");
    await expect(async () => folders.open(id, "claude")).rejects.toThrow("Not a conversation id.");
    await expect(async () => folders.remove(id)).rejects.toThrow("Not a conversation id.");
    expect(await readdir(root)).toEqual(["outside.txt"]);
  },
);

it("offers the harnesses that this machine has, and never a login inside a sandbox", () => {
  const local = localHarnesses();
  expect(local.map(({ id }) => id)).toEqual(expect.arrayContaining(["claude", "codex"]));
  for (const { accepts } of local) expect(accepts).toContain("login");
  for (const id of HarnessId.options) {
    const { accepts } = sandboxed(id, dockerSandbox());
    expect(accepts.length).toBeGreaterThan(0);
    expect(accepts).not.toContain("login");
  }
});
