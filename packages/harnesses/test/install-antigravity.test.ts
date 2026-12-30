import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("leaves a program alone that is already there", async () => {
  const folder = await mkdtemp(join(tmpdir(), "harness-install-"));
  const target = join(folder, "localharness");
  await writeFile(target, "a program");
  const script = fileURLToPath(new URL("../src/install-antigravity.ts", import.meta.url));
  const { status, stdout } = spawnSync(process.execPath, ["--no-warnings", script, target], {
    encoding: "utf8",
  });
  expect([status, stdout]).toEqual([0, expect.stringContaining(`is already at ${target}`)]);
  expect(await readFile(target, "utf8")).toBe("a program");
  await rm(folder, { recursive: true });
});
