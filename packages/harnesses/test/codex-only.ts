import type { Harness } from "@levanify/harness-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { replyIn, resultIn, setup } from "./setup.ts";

/** What only Codex can do, and could do wrong. */
export function codexOnly(harness: Harness) {
  let world: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    world = await setup([harness]);
  });
  afterAll(() => world.close());

  it("does not take the end of a sub-agent for the end of the turn", async () => {
    const events = await world.turn(
      await world.conversation(),
      "codex",
      "spawn say from the child",
    );
    expect(resultIn(events)).toEqual({ status: "completed" });
    expect(replyIn(events)).toBe("the final answer");
    expect(JSON.stringify(world.model.seen.map(({ body }) => body))).toContain("from the child");
  });

  it("does nothing once the turn has ended, not even for a goal of its own", async () => {
    const goal = 'script goals__create_goal({objective:"count to ten"})';
    await world.turn(await world.conversation(), "codex", goal);
    const calls = world.model.seen.length;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(world.model.seen).toHaveLength(calls);
  });
}
