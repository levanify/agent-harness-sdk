import { PassThrough } from "node:stream";
import { expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Result, Schema, Scope } from "effect";
import { makePeer } from "../src/rpc.ts";

/** Programs add fields with every version, and every one of them says which JSON-RPC it speaks. */
it.live("reads messages that say more than we know", () =>
  Effect.gen(function* () {
    const [input, output] = [new PassThrough(), new PassThrough()];
    let said = "";
    output.on("data", (chunk) => {
      said += chunk;
    });
    const peer = yield* makePeer(input, output);
    const say = (message: object) =>
      input.write(`${JSON.stringify({ jsonrpc: "2.0", added: true, ...message })}\n`);
    const heard: string[] = [];
    peer.onNotification = (method) => Result.succeed(heard.push(method));
    peer.onRequest = (method) => Effect.succeed(`answer to ${method}`);

    const asked = yield* Effect.forkChild(
      peer.call("open", {}, Schema.Struct({ id: Schema.String })),
      { startImmediately: true },
    );
    say({ method: "told" });
    say({ id: "theirs", method: "may I" });
    say({ id: 1, result: { id: "session", added: 1 } });
    const answer = yield* Effect.timeoutOption(Fiber.join(asked), "2 seconds");
    expect(answer).toMatchObject({ _tag: "Some", value: { id: "session" } });
    expect(heard).toEqual(["told"]);
    yield* Effect.promise(() => expect.poll(() => said).toContain("answer to may I"));

    const refused = yield* Effect.forkChild(peer.call("run", {}, Schema.Unknown), {
      startImmediately: true,
    });
    say({ id: 2, error: { code: 5, message: "No.", data: {} } });
    expect(yield* Effect.flip(Fiber.join(refused))).toMatchObject({ code: 5, message: "No." });
  }),
);

it.live("answers every call when it is no longer listened to", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const peer = yield* Scope.provide(makePeer(new PassThrough(), new PassThrough()), scope);
    const asked = yield* Effect.forkChild(peer.call("run", {}, Schema.Unknown), {
      startImmediately: true,
    });
    yield* Scope.close(scope, Exit.void);
    const answer = yield* Effect.timeoutOption(Effect.flip(Fiber.join(asked)), "2 seconds");
    expect(answer).toMatchObject({ _tag: "Some", value: { _tag: "ProgramEnded" } });
  }),
);
