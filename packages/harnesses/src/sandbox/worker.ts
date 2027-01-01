/** Runs inside the sandbox: one harness session, driven over stdin and stdout. */
import { Answers, type HarnessSession, run, TurnStopped } from "@levanify/harness-core/effect";
import { Effect, Exit, type Result, Schema, Scope } from "effect";
import { harnesses } from "../registry.ts";
import { makePeer } from "../rpc.ts";
import { serverAsks } from "./protocol.ts";
import { openTunnel } from "./tunnel.ts";

const main = Effect.gen(function* () {
  const peer = yield* makePeer(process.stdin, process.stdout);
  const tunnel = yield* openTunnel(peer, process.stdout);
  const inside = (url: string) => tunnel.origin + new URL(url).pathname;
  /** Of the harness, which ends when the server says so, or when it is gone. */
  const scope = yield* Scope.fork(yield* Effect.scope);
  let session: HarnessSession | undefined;

  const asked = <T, E>(method: string, params: object, shape: Schema.Codec<T, E>) =>
    Effect.mapError(peer.call(method, params, shape), () => new TurnStopped());
  const start = (wanted: Extract<Asked, { type: "start" }>["value"]) => {
    const { access, mcpServers } = wanted.options;
    return harnesses[wanted.harness]
      .create({ isolated: true })
      .start({
        ...wanted.options,
        access: access.type === "api" ? { ...access, baseUrl: inside(access.baseUrl) } : access,
        mcpServers: mcpServers.map(({ name, url }) => ({ name, url: inside(url) })),
      })
      .pipe(
        Scope.provide(scope),
        Effect.map((started) => {
          session = started;
          return { id: started.id };
        }),
        Effect.catchTag("SessionLost", () => Effect.succeed({ lost: true })),
      );
  };

  peer.onNotification = tunnel.receive;
  peer.onRequest = (method, params) =>
    Effect.flatMap(Effect.fromResult(serverAsks(method, params)), (wanted): Work => {
      if (wanted?.type === "start") return start(wanted.value);
      if (!wanted) return Effect.fail({ message: `Unsupported: ${method}` });
      if (!session) return Effect.fail({ message: "There is no session." });
      switch (wanted.type) {
        case "run":
          return session.run(wanted.value.prompt, {
            start: (item) => peer.notify("item.started", { item }),
            delta: (itemId, delta) => peer.notify("item.delta", { itemId, delta }),
            complete: (item, status) => peer.notify("item.completed", { item, status }),
            notice: (message) => peer.notify("notice", { message }),
            approve: (call, reason) => asked("approve", { call, reason }, Schema.Boolean),
            question: (questions) => asked("question", { questions }, Answers),
          });
        case "interrupt":
          return session.interrupt;
        case "close":
          return Scope.close(scope, Exit.void);
      }
    });
  // The server is gone, or is done with us.
  yield* peer.closed;
});
type Asked = NonNullable<Result.Result.Success<ReturnType<typeof serverAsks>>>;
type Work = Effect.Effect<unknown, { readonly message: string }>;

const done = () => process.exit(0);
// Its log goes to stderr: what it says on stdout is for the server.
run(Effect.scoped(main)).then(done, done);
