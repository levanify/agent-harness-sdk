import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { agyHarness } from "../src/agy.ts";
import { conformance } from "./conformance.ts";
import { setup } from "./setup.ts";

/** Google's program cannot be downloaded without its installer, so CI does not have it. */
describe.skipIf(spawnSync("agy", ["--version"]).status !== 0)("agy", () => {
  conformance(agyHarness());

  it("offers no shell, no writing and no web to a conversation without a workspace", async () => {
    const world = await setup([agyHarness()]);
    const on = await world.conversation({ mcpServers: [world.probe] });
    await world.turn(on, "antigravity", "say hello");
    const tools = world.model.seen
      .flatMap(({ body }) => body.tools ?? [])
      .flatMap((tool) => tool.functionDeclarations ?? [])
      .map(({ name }) => name);
    expect([...new Set(tools)].sort()).toEqual([
      "ask_question",
      "call_mcp_tool",
      "list_resources",
      "manage_task",
      "read_file",
      "read_resource",
    ]);
    await world.close();
  });
});
