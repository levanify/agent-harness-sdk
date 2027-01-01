/** The same harness, with its process inside a sandbox. */
import {
  type Harness,
  type HarnessId,
  PartFailed,
  SessionLost,
  type TurnContext,
  TurnOutcome,
} from "@levanify/harness-core/effect";
import { Effect, Result, Schema } from "effect";
import type { ProgramEnded, ProgramRefused, Unexpected } from "../errors.ts";
import { harnesses } from "../registry.ts";
import { makePeer } from "../rpc.ts";
import { fromWorker, Started, workerAsks } from "./protocol.ts";
import type { Sandbox } from "./sandbox.ts";
import { serveTunnel } from "./tunnel.ts";

/** What the harness gets to write its session down, before everything in the sandbox is ended. */
const LAST = "5 seconds";

const failed = (cause: ProgramEnded | ProgramRefused | Unexpected | string) =>
  new PartFailed({ part: "harness", cause });

export const sandboxedHarness = (id: HarnessId, sandbox: Sandbox): Harness => ({
  id,
  accepts: harnesses[id].create({ isolated: true }).accepts.filter((type) => type !== "login"),
  start: Effect.fnUntraced(function* (options) {
    const { access } = options;
    if (access.type !== "api") return yield* failed("A sandbox cannot use this machine's login.");
    const { stdin, stdout, workspace, home } = yield* sandbox.start(options);
    const peer = yield* makePeer(stdout, stdin);
    const http = yield* serveTunnel(peer, stdin, new URL("./", access.baseUrl));
    let turn: TurnContext | undefined;
    peer.onNotification = (method, params) => {
      if (!method.startsWith("http."))
        return Result.map(
          fromWorker(method, params),
          (heard) => turn && heard && tell(turn, heard),
        );
      http(method, params);
      return Result.void;
    };
    peer.onRequest = (method, params) =>
      Effect.flatMap(Effect.fromResult(workerAsks(method, params)), (asked): Answering => {
        if (!asked || !turn) return Effect.fail({ message: `Unexpected: ${method}` });
        return asked.type === "approve"
          ? turn.approve(asked.value.call, asked.value.reason)
          : turn.question(asked.value.questions);
      });

    const inside = { harness: id, options: { ...options, workspace, home } };
    const started = yield* Effect.mapError(peer.call("start", inside, Started), failed);
    if ("lost" in started) return yield* new SessionLost();
    // Lets the harness write its session down first.
    yield* Effect.addFinalizer(() =>
      Effect.exit(Effect.timeoutOption(peer.call("close", {}, Schema.Unknown), LAST)),
    );
    return {
      id: started.id,
      run: (prompt, context) =>
        Effect.suspend(() => {
          turn = context;
          return Effect.mapError(peer.call("run", { prompt }, TurnOutcome), failed);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              turn = undefined;
            }),
          ),
        ),
      interrupt: Effect.asVoid(Effect.mapError(peer.call("interrupt", {}, Schema.Unknown), failed)),
    };
  }),
});

type Answering = Effect.Effect<unknown, { readonly message: string }>;
type Heard = NonNullable<Result.Result.Success<ReturnType<typeof fromWorker>>>;
/** What a model's commands can forge in there is at most the shape of its own conversation. */
function tell(turn: TurnContext, heard: Heard): void {
  switch (heard.type) {
    case "item.started":
      turn.start(heard.value.item);
      break;
    case "item.delta":
      turn.delta(heard.value.itemId, heard.value.delta);
      break;
    case "item.completed":
      turn.complete(heard.value.item, heard.value.status);
      break;
    case "notice":
      turn.notice(heard.value.message);
  }
}
