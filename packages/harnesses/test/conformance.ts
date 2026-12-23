import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Harness } from "@levanify/harness-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEY, MCP_TOKEN, ofType, pictures, replyIn, resultIn, setup, toolsIn } from "./setup.ts";

/** What every harness must do the same. Runs the lab's real program against a scripted model. */
export function conformance(harness: Harness, { workspace }: { workspace?: string } = {}) {
  const { id } = harness;
  describe(id, () => {
    let world: Awaited<ReturnType<typeof setup>>;
    beforeAll(async () => {
      world = await setup([harness]);
    });
    afterAll(() => world.close());

    const conversation: typeof world.conversation = (settings) => world.conversation(settings);
    const allow = () => ({ type: "approval", decision: "allow" }) as const;

    it("streams a reply and reports usage", async () => {
      const events = await world.turn(await conversation(), id, "say hello from the model");
      expect(replyIn(events)).toBe("hello from the model");
      const streamed = ofType(events, "item.delta").map(({ delta }) => delta);
      expect(streamed.length).toBeGreaterThan(1);
      expect(streamed.join("").trim()).toBe("hello from the model");
      expect(resultIn(events)).toEqual({ status: "completed" });
      expect(ofType(events, "turn.ended")[0]?.usage).toMatchObject({
        inputTokens: expect.any(Number),
        outputTokens: 20,
      });
    });

    it("asks before an MCP tool, runs it with the real token and shows the result", async () => {
      const on = await conversation({ mcpServers: [world.probe] });
      const events = await world.turn(on, id, 'mcp add {"a":2,"b":3}', { request: allow });
      expect(ofType(events, "request.opened").map(({ request }) => request)).toMatchObject([
        { type: "approval", kind: "mcp", server: "probe", name: "add", input: { a: 2, b: 3 } },
      ]);
      expect(toolsIn(events)).toMatchObject([
        { kind: "mcp", server: "probe", name: "add", status: "completed", output: "sum=5" },
      ]);
      expect(replyIn(events)).toContain("sum=5");
      expect(world.mcp.calls.at(-1)).toEqual({ name: "add", authorization: `Bearer ${MCP_TOKEN}` });
    });

    it("can use a server whose tools have schemas with several types", async () => {
      const text = { type: ["string", "null"], maxLength: 9 };
      const inputSchema = { type: "object", properties: { text, list: { items: text } } };
      world.mcp.extra.push({ name: "echo", description: "Repeats", inputSchema });
      const on = await conversation({ mcpServers: [{ ...world.probe, trusted: true }] });
      const events = await world.turn(on, id, 'mcp echo {"text":"back"}');
      world.mcp.extra.pop();
      expect(toolsIn(events)).toMatchObject([{ name: "echo", output: '{"text":"back"}' }]);
    });

    it("does not run a tool the user declines, and lets the model go on", async () => {
      const on = await conversation({ mcpServers: [world.probe] });
      const calls = world.mcp.calls.length;
      const events = await world.turn(on, id, 'mcp add {"a":2,"b":3}', {
        request: () => ({ type: "approval", decision: "deny" }),
      });
      expect(world.mcp.calls).toHaveLength(calls);
      expect(toolsIn(events)).toMatchObject([{ name: "add", status: "declined" }]);
      expect(resultIn(events)).toEqual({ status: "completed" });
    });

    it("does not ask for a trusted server, or again after allowing for the conversation", async () => {
      const trusted = await conversation({ mcpServers: [{ ...world.probe, trusted: true }] });
      const events = await world.turn(trusted, id, 'mcp add {"a":2,"b":3}');
      expect(ofType(events, "request.opened")).toEqual([]);
      expect(toolsIn(events)).toMatchObject([{ status: "completed" }]);

      const on = await conversation({ mcpServers: [world.probe] });
      await world.turn(on, id, 'mcp add {"a":2,"b":3}', {
        request: () => ({ type: "approval", decision: "allow_always" }),
      });
      const again = await world.turn(on, id, 'mcp add {"a":4,"b":5}');
      expect(ofType(again, "request.opened")).toEqual([]);
      expect(replyIn(again)).toContain("sum=9");
    });

    it("puts the model's question to the user", async () => {
      const events = await world.turn(await conversation(), id, "ask", {
        request: (request) => {
          if (request.type !== "question") throw new Error("Expected a question.");
          const [question] = request.questions;
          expect(question).toMatchObject({ text: "Which color?" });
          expect(question?.options.map(({ label }) => label)).toEqual(["Red", "Blue"]);
          return { type: "question", answers: { [question?.id ?? ""]: ["Blue"] } };
        },
      });
      expect(ofType(events, "request.resolved")).toMatchObject([{ outcome: "answered" }]);
      expect(replyIn(events)).toContain("Blue");
    });

    it("sees images, and still does in the next turn", async () => {
      const on = await conversation();
      const { red, blue } = pictures;
      expect(replyIn(await world.turn(on, id, "look", { images: [red, blue] }))).toBe(
        "I see red blue",
      );
      expect(replyIn(await world.turn(on, id, "look"))).toBe("I see red blue");
      expect(resultIn(await world.turn(on, id, "", { images: [red] }))).toEqual({
        status: "completed",
      });
    });

    it("says why a tool failed", async () => {
      const on = await conversation({ mcpServers: [{ ...world.probe, trusted: true }] });
      const events = await world.turn(on, id, 'mcp add {"a":-1,"b":2}');
      const [tool] = toolsIn(events);
      expect(tool).toMatchObject({ kind: "mcp", status: "failed" });
      expect(tool?.output).toContain("too small");
      expect(resultIn(events)).toEqual({ status: "completed" });
    });

    it("runs shell commands in the workspace only when it has one, without any real key", async () => {
      const on = await conversation({ tools: "workspace" });
      const events = await world.turn(on, id, "shell pwd; env; echo hi > made.txt", {
        request: allow,
      });
      expect(ofType(events, "request.opened")).toMatchObject([{ request: { kind: "command" } }]);
      const [tool] = toolsIn(events);
      expect(tool).toMatchObject({ kind: "command", status: "completed" });
      expect(tool?.output).toContain(workspace ?? join(world.root, on, "workspace"));
      expect(tool?.output).not.toContain(KEY);
      expect(await readFile(join(world.root, on, "workspace", "made.txt"), "utf8")).toBe("hi\n");

      const without = await conversation();
      await world.turn(without, id, "shell echo hi > made.txt", { request: allow });
      expect(await readdir(join(world.root, without, "workspace"))).toEqual([]);
    });

    it("stops when asked, and carries on with what it knew", async () => {
      const on = await conversation();
      await world.turn(on, id, "say marker-before");
      const stopped = await world.turn(on, id, "slow", {
        event: (event) => {
          if (event.type === "item.delta") void world.engine.interrupt(on);
        },
      });
      expect(resultIn(stopped)).toEqual({ status: "interrupted" });
      const started = ofType(stopped, "item.started").map(({ item }) => item.id);
      const completed = ofType(stopped, "item.completed").map(({ item }) => item.id);
      expect(completed).toEqual(expect.arrayContaining(started));

      const next = await world.turn(on, id, "recall");
      expect(replyIn(next)).toContain("marker-before");
      expect(ofType(next, "handoff")).toEqual([]);
    });

    it("resumes its own session after a restart, without being told the history again", async () => {
      const on = await conversation();
      await world.turn(on, id, "say marker-first");
      await world.restart();
      const events = await world.turn(on, id, "recall");
      expect(replyIn(events)).toContain("marker-first");
      expect(ofType(events, "handoff")).toEqual([]);
    });

    it("starts over from the log when its session is gone", async () => {
      const on = await conversation();
      await world.turn(on, id, "say marker-lost");
      await world.engine.close();
      const { rm } = await import("node:fs/promises");
      await rm(join(world.root, on, id), { recursive: true });
      await world.restart();
      const events = await world.turn(on, id, "recall");
      expect(replyIn(events)).toContain("marker-lost");
      expect(ofType(events, "handoff")).toMatchObject([
        { handoff: { mode: "full", carriedItems: 2 } },
      ]);
    });

    it("fails at once when its process died in between, and then works again", async () => {
      const on = await conversation();
      await world.turn(on, id, "say marker-alive");
      spawnSync("pkill", ["-KILL", "-P", String(process.pid)]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const failed = await world.turn(on, id, "say hello");
      expect(resultIn(failed)).toMatchObject({ status: "failed", code: "harness" });
      expect(replyIn(await world.turn(on, id, "recall"))).toContain("marker-alive");
    });

    it("says when the key is wrong, and works again with the right one", async () => {
      const on = await conversation();
      world.useKey("wrong-key");
      const failed = await world.turn(on, id, "say hello");
      world.useKey(KEY);
      expect(resultIn(failed)).toMatchObject({ status: "failed", code: "auth" });
      expect(replyIn(failed)).toBe("");
      expect(replyIn(await world.turn(on, id, "say hello again"))).toBe("hello again");
    });

    it("leaves no real key or token in the files of the harness", async () => {
      const on = await conversation({ mcpServers: [{ ...world.probe, trusted: true }] });
      await world.turn(on, id, 'mcp add {"a":1,"b":1}');
      await world.engine.close();
      const files = await readdir(join(world.root, on), { recursive: true, withFileTypes: true });
      expect(files.length).toBeGreaterThan(2);
      for (const file of files.filter((entry) => entry.isFile())) {
        const content = await readFile(join(file.parentPath, file.name), "latin1");
        expect(content.includes(KEY) || content.includes(MCP_TOKEN), file.name).toBe(false);
      }
      await world.restart();
    });
  });
}
