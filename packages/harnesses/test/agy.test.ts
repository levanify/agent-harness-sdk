import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisedHarness } from "@levanify/harness-core/effect";
import { describe, expect, it } from "vitest";
import { makeAgy } from "../src/agy.ts";
import { conformance } from "./conformance.ts";
import { replyIn, setup, toolsIn } from "./setup.ts";

/** Google's program cannot be downloaded without its installer, so CI does not have it. */
describe.skipIf(spawnSync("agy", ["--version"]).status !== 0)("agy", () => {
  conformance(promisedHarness(makeAgy()));

  it("offers no shell, no writing and no web to a conversation without a workspace", async () => {
    const world = await setup([promisedHarness(makeAgy())]);
    const on = await world.conversation({ mcpServers: [world.probe] });
    await world.turn(on, "antigravity", "say hello");
    const tools = world.model.seen
      .flatMap(({ body }) => body.tools ?? [])
      .flatMap((tool) => tool.functionDeclarations ?? [])
      .map(({ name }) => name);
    expect([...new Set(tools)].sort()).toEqual([
      "ask_question",
      "list_resources",
      "manage_task",
      // As a tool of its own, so that the model knows its arguments.
      "mcp_probe_add",
      "read_file",
      "read_resource",
    ]);
    await world.close();
  });

  it("does not show how it looks up its own tools", async () => {
    const world = await setup([promisedHarness(makeAgy())]);
    const on = await world.conversation({ mcpServers: [world.probe] });
    const notes = join(world.root, on, "antigravity/agy/antigravity-cli/mcp/probe/add.json");
    const events = await world.turn(on, "antigravity", `read ${notes}`);
    expect(replyIn(events)).toContain("result:");
    expect(toolsIn(events)).toEqual([]);
    await world.close();
  });

  it("reads no file of this machine for a conversation without a workspace", async () => {
    const folder = await mkdtemp(join(tmpdir(), "harness-private-"));
    const file = join(folder, "diary.txt");
    await writeFile(file, "dear diary");
    const world = await setup([promisedHarness(makeAgy())]);
    const on = await world.conversation({ mcpServers: [world.probe] });
    const events = await world.turn(on, "antigravity", `read ${file}`);
    expect(toolsIn(events)).toMatchObject([{ name: "read_file", status: "declined" }]);
    expect(JSON.stringify([events, world.model.seen])).not.toContain("dear diary");
    await world.close();
    await rm(folder, { recursive: true });
  });
});
