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
      world = await setup([harness], [new URL(dead.url).host]);
    });
    afterAll(() => world.close());

    const conversation: typeof world.conversation = (settings) => world.conversation(settings);
    /** Nothing listens there. */
    const dead = { name: "dead", url: "http://127.0.0.1:9/mcp" };
    const allow = () => ({ type: "approval", decision: "allow" }) as const;

    it("streams a reply and reports usage", async () => {
      const events = await world.turn(await conversation(), id, "say hello from the model");
      expect(replyIn(events)).toBe("hello from the model");
      const streamed = ofType(events, "item.delta").map(({ delta }) => delta);
      expect(streamed.length).toBeGreaterThan(1);
      expect(streamed.join("").trim()).toBe("hello from the model");
      expect(resultIn(events)).toEqual({ status: "completed" });
      expect(ofType(events, "turn.ended")[0]?.usage).toEqual({
        inputTokens: 100,
        cachedInputTokens: 40,
        outputTokens: 20,
      });
    });

    it("shows what the model thinks apart from what it says", async () => {
      const events = await world.turn(await conversation(), id, "think hello");
      const said = ofType(events, "item.completed").map(({ item }) =>
        item.type === "tool" ? item.name : [item.type, item.text.trim()],
      );
      expect(said.slice(1)).toEqual([
        ["reasoning", "Let me think. hello"],
        ["message", "hello"],
      ]);
      const [thought] = ofType(events, "item.started");
      expect(thought?.item.type).toBe("reasoning");
      expect(ofType(events, "item.delta")[0]?.itemId).toBe(thought?.item.id);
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
      // Whoever takes over knows what was answered.
      expect(toolsIn(events)[0]?.output).toContain("Blue");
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

    it("asks before it writes a file, and says that it was a file", async () => {
      const on = await conversation({ tools: "workspace" });
      const path = join(workspace ?? join(world.root, on, "workspace"), "note.txt");
      const events = await world.turn(on, id, `write ${path} hello`, { request: allow });
      const [opened, ...others] = ofType(events, "request.opened");
      expect(others).toEqual([]);
      expect(opened?.request).toMatchObject({ type: "approval", kind: "edit" });
      expect(JSON.stringify(opened)).toContain("note.txt");
      expect(toolsIn(events)).toMatchObject([{ kind: "edit", status: "completed" }]);
      const made = await readFile(join(world.root, on, "workspace", "note.txt"), "utf8");
      expect(made.trim()).toBe("hello");
    });

    it.each(["command", "edit"] as const)("does not do a declined %s", async (kind) => {
      const on = await conversation({ tools: "workspace" });
      const path = join(workspace ?? join(world.root, on, "workspace"), "no.txt");
      const text = kind === "edit" ? `write ${path} hello` : "shell echo hi > no.txt";
      const events = await world.turn(on, id, text, {
        request: () => ({ type: "approval", decision: "deny" }),
      });
      expect(ofType(events, "request.opened")).toMatchObject([{ request: { kind } }]);
      expect(await readdir(join(world.root, on, "workspace"))).toEqual([]);
      expect(toolsIn(events)).toMatchObject([{ kind, status: "declined" }]);
      expect(resultIn(events)).toEqual({ status: "completed" });
    });

    it("asks nobody in a conversation that allows everything", async () => {
      const settings = { tools: "workspace", approval: "auto" } as const;
      const on = await conversation({ ...settings, mcpServers: [world.probe] });
      const folder = join(world.root, on, "workspace");
      const path = join(workspace ?? folder, "note.txt");
      for (const text of [
        `write ${path} hi`,
        "shell echo hi > made.txt",
        'mcp add {"a":2,"b":3}',
      ]) {
        const events = await world.turn(on, id, text);
        expect(ofType(events, "request.opened")).toEqual([]);
        expect(toolsIn(events)).toMatchObject([{ status: "completed" }]);
      }
      expect((await readdir(folder)).sort()).toEqual(["made.txt", "note.txt"]);
    });

    it("asks before any command, however harmless", async () => {
      const on = await conversation({ tools: "workspace" });
      const events = await world.turn(on, id, "shell pwd", { request: allow });
      expect(ofType(events, "request.opened")).toHaveLength(1);
    });

    it("says which server is missing, and answers without it", async () => {
      const on = await conversation({ mcpServers: [dead, { ...world.probe, trusted: true }] });
      // The second turn too, in which the program may not try again.
      for (const _ of [1, 2]) {
        const events = await world.turn(on, id, 'mcp add {"a":2,"b":3}');
        expect(ofType(events, "notice").map(({ message }) => message)).toEqual([
          expect.stringContaining('"dead"'),
        ]);
        expect(replyIn(events)).toContain("sum=5");
        expect(resultIn(events)).toEqual({ status: "completed" });
      }
    });

    it("waits for a server that is slow to start", async () => {
      world.mcp.slowDown(1_000);
      const on = await conversation({ mcpServers: [{ ...world.probe, trusted: true }] });
      const events = await world.turn(on, id, 'mcp add {"a":2,"b":3}');
      world.mcp.slowDown(0);
      expect(ofType(events, "notice")).toEqual([]);
      expect(replyIn(events)).toContain("sum=5");
    });

    it("does not take half a reply for a whole one when the connection breaks", async () => {
      const whole = "a b c d e f g h i j k l m n o p";
      const events = await world.turn(await conversation(), id, `cut ${whole}`);
      const replies = ofType(events, "item.completed").flatMap(({ item, status }) =>
        item.type === "message" && item.role === "assistant" && status === "completed"
          ? [item.text.trim()]
          : [],
      );
      // Not every program asks again. One that does not has to say so.
      expect(replies).toEqual(resultIn(events)?.status === "completed" ? [whole] : []);
    });

    it("says when the provider has had enough", async () => {
      const events = await world.turn(await conversation(), id, "refuse 429");
      expect(resultIn(events)).toMatchObject({ status: "failed", code: "rate_limit" });
    });

    it("does not claim to know how a tool ended that was running when it was stopped", async () => {
      const on = await conversation({ mcpServers: [{ ...world.probe, trusted: true }] });
      const calls = world.mcp.calls.length;
      const stopped = await world.turn(on, id, "mcp wait {}", {
        event: async ({ type }) => {
          if (type !== "item.started") return;
          await expect
            .poll(() => world.mcp.calls.length, { timeout: 20_000 })
            .toBeGreaterThan(calls);
          await world.engine.interrupt(on);
        },
      });
      world.mcp.goOn();
      expect(resultIn(stopped)).toEqual({ status: "interrupted" });
      expect(toolsIn(stopped)).toMatchObject([{ name: "wait", status: "interrupted" }]);
      expect(toolsIn(stopped)[0]?.output).toBeUndefined();
      expect(replyIn(await world.turn(on, id, "say hello"))).toBe("hello");
      expect(JSON.stringify(world.model.seen.at(-1)?.body)).toContain("probe.wait");
    });

    it("stops while it waits for the user, whose silence is not a no", async () => {
      for (const text of ['mcp add {"a":2,"b":3}', "ask"]) {
        const on = await conversation({ mcpServers: [world.probe] });
        const events = await world.turn(on, id, text, {
          event: ({ type }) => {
            if (type === "request.opened") void world.engine.interrupt(on);
          },
        });
        expect(resultIn(events)).toEqual({ status: "interrupted" });
        expect(toolsIn(events)).toMatchObject([{ status: "interrupted" }]);
        expect(replyIn(events)).toBe("");
      }
    });

    it("stops at once, however early it is asked", async () => {
      const on = await conversation();
      await world.turn(on, id, "say hello");
      // It matters whether the stop comes before the program has begun, so try around that moment.
      for (const ms of [0, 1, 2, 0, 1, 2, 5, 50]) {
        const calls = world.model.seen.length;
        let asked = 0;
        const events = await world.turn(on, id, "slow", {
          event: ({ type }) => {
            // The user's own message. The harness is only now being told of it.
            if (type !== "item.completed" || asked) return;
            asked = Date.now();
            setTimeout(() => void world.engine.interrupt(on), ms);
          },
        });
        // After ten seconds the engine ends a program that did not listen.
        expect(Date.now() - asked).toBeLessThan(9_000);
        expect(resultIn(events)).toEqual({ status: "interrupted" });
        expect(world.model.seen.length - calls).toBeLessThan(3);
      }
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

    it("ends the turn of a session that is closed", async () => {
      const session = await world.session(harness);
      let begin = () => {};
      const begun = new Promise<void>((resolve) => {
        begin = resolve;
      });
      const nothing = () => {};
      const running = session.run(
        { text: "slow", images: [] },
        {
          ...{ start: nothing, complete: nothing, notice: nothing, delta: () => begin() },
          approve: async (): Promise<boolean> => false,
          question: async () => ({}),
        },
      );
      await begun;
      await session.close();
      // Not how: Antigravity says of a turn that is cut off that it has finished.
      const ended = running.then(
        () => "ended",
        () => "ended",
      );
      const late = new Promise((resolve) => setTimeout(resolve, 10_000, "still runs"));
      expect(await Promise.race([ended, late])).toBe("ended");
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
