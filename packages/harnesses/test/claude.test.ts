import { expect, it } from "vitest";
import { claudeHarness } from "../src/index.ts";
import { conformance } from "./conformance.ts";
import { setup } from "./setup.ts";

conformance(claudeHarness());

it("offers no background commands, whose replies would be taken for the next turn's", async () => {
  const world = await setup([claudeHarness()]);
  await world.turn(await world.conversation({ tools: "workspace" }), "claude", "say hello");
  const tools = world.model.seen.flatMap(({ body }) => body.tools ?? []);
  const bash = tools.find(({ name }) => name === "Bash");
  expect(Object.keys(bash.input_schema.properties)).toContain("command");
  expect(Object.keys(bash.input_schema.properties)).not.toContain("run_in_background");
  await world.close();
});
