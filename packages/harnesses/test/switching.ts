import type { Harness } from "@levanify/harness-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ofType, pictures, replyIn, setup, toolsIn } from "./setup.ts";

/** One conversation that goes from harness to harness. Needs all three. */
export function switching(harnesses: Harness[]) {
  let world: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    world = await setup(harnesses);
  });
  afterAll(() => world.close());

  it("carries one conversation through all three harnesses and back", async () => {
    const id = await world.conversation({
      mcpServers: [{ ...world.probe, trusted: true }],
    });

    await world.turn(id, "claude", "say marker-claude");

    const codex = await world.turn(id, "codex", "recall");
    expect(replyIn(codex)).toBe("I know marker-claude");
    expect(ofType(codex, "handoff")).toMatchObject([
      { handoff: { mode: "full", from: ["claude"], carriedItems: 2, omittedItems: 0 } },
    ]);
    // The same tools are there, whoever answers.
    expect(toolsIn(await world.turn(id, "codex", 'mcp add {"a":20,"b":22}'))).toMatchObject([
      { server: "probe", name: "add", output: "sum=42" },
    ]);

    const antigravity = await world.turn(id, "antigravity", "say marker-gemini");
    expect(ofType(antigravity, "handoff")).toMatchObject([
      { handoff: { mode: "full", from: ["claude", "codex"] } },
    ]);

    // Claude continues its own session and hears only what it missed.
    const back = await world.turn(id, "claude", "recall");
    expect(replyIn(back)).toBe("I know marker-claude marker-gemini");
    expect(ofType(back, "handoff")).toMatchObject([
      { handoff: { mode: "delta", from: ["codex", "antigravity"] } },
    ]);
    const lastPrompt = JSON.stringify(
      world.model.seen.findLast(({ url }) => /messages/.test(url))?.body,
    );
    expect(lastPrompt).toContain("sum=42");

    // Every conversation starts empty.
    const other = await world.conversation();
    expect(replyIn(await world.turn(other, "codex", "recall"))).toBe("I know nothing");
  });

  it("shows images to whoever takes over", async () => {
    const id = await world.conversation();
    const { red, green, blue } = pictures;
    await world.turn(id, "claude", "say marker-first", { images: [red] });
    const codex = await world.turn(id, "codex", "look", { images: [green] });
    expect(replyIn(codex)).toBe("I see red green");
    const antigravity = await world.turn(id, "antigravity", "look", { images: [blue] });
    expect(replyIn(antigravity)).toBe("I see red green blue");
    const back = await world.turn(id, "claude", "look");
    expect(replyIn(back)).toBe("I see red green blue");
  });
}
