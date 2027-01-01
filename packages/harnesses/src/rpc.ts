/** JSON-RPC over lines, both ways. */
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { Deferred, Effect, Exit, Result, Schema, Scope, Stream } from "effect";
import { ProgramEnded, ProgramRefused, TooLong, type Unexpected } from "./errors.ts";
import type { Program } from "./programs.ts";
import { jsonIn, reader } from "./shapes.ts";

/** No honest message comes near this. Without a limit, one endless line would fill the memory. */
const MAX_LINE = 64 * 1024 * 1024;

const Id = Schema.Union([Schema.String, Schema.Finite]);
const params = Schema.optional(Schema.Unknown);
/** The first that fits. Whatever else has an id is an answer, so that no call waits for ever. */
const Message = Schema.Union([
  Schema.Struct({ id: Id, method: Schema.String, params }),
  Schema.Struct({ method: Schema.String, params }),
  Schema.Struct({
    id: Id,
    error: Schema.Struct({ code: Schema.Finite, message: Schema.String }),
  }),
  Schema.Struct({ id: Id, result: Schema.optional(Schema.Unknown) }),
]);
const message = reader(Message);

/** The lines of each piece, as it comes. The next one is only taken when the last one was worked on. */
const linesOf = (input: Readable): Stream.Stream<string[], ProgramEnded | TooLong> =>
  Stream.suspend(() => {
    const decoder = new StringDecoder("utf8");
    let parts: string[] = [];
    let length = 0;
    const pieces: AsyncIterable<Buffer> = input;
    return Stream.fromAsyncIterable(
      pieces,
      () => new ProgramEnded({ message: "The harness process ended." }),
    ).pipe(
      Stream.mapEffect((piece) => {
        const [first = "", ...rest] = decoder.write(piece).split("\n");
        const lines: string[] = [];
        parts.push(first);
        length += first.length;
        for (const next of rest) {
          lines.push(parts.join(""));
          parts = [next];
          length = next.length;
        }
        return length > MAX_LINE
          ? new TooLong({ message: "A harness sent a line without an end." })
          : Effect.succeed(lines.filter((line) => line.trim()));
      }),
    );
  });

type Heard = Effect.Effect<unknown, { readonly message: string }>;

export const makePeer = Effect.fnUntraced(function* (input: Readable, output: Writable) {
  const scope = yield* Effect.scope;
  const calls = new Map<
    string | number,
    Deferred.Deferred<unknown, ProgramRefused | ProgramEnded>
  >();
  const closed = Deferred.makeUnsafe<void>();
  const gone = () => new ProgramEnded({ message: "The harness process ended." });
  let next = 1;
  let isOver = false;
  output.on("error", () => {});

  const send = (one: object) => {
    if (output.writable) output.write(`${JSON.stringify({ jsonrpc: "2.0", ...one })}\n`);
  };

  const peer = {
    /** What it tells. Nothing here waits, so what it says is heard in its order. */
    onNotification: (_method: string, _params: unknown): Result.Result<unknown, Unexpected> =>
      Result.succeed(undefined),
    /** What it asks. The result is the reply, and a failure becomes an error reply. */
    onRequest: (method: string, _params: unknown): Heard =>
      Effect.fail({ message: `Unsupported: ${method}` }),

    /** Done when nothing more can come from it. */
    closed: Deferred.await(closed),

    /** `shape` is what we need of the answer. */
    call: <T, E>(method: string, params: unknown, shape: Schema.Codec<T, E>) =>
      Effect.suspend(() => {
        if (isOver) return gone();
        const id = next++;
        const answer = Deferred.makeUnsafe<unknown, ProgramRefused | ProgramEnded>();
        calls.set(id, answer);
        send({ id, method, params });
        return Effect.flatMap(Deferred.await(answer), (result) =>
          Effect.fromResult(reader(shape)(result)),
        ).pipe(Effect.ensuring(Effect.sync(() => calls.delete(id))));
      }),

    notify(method: string, params?: unknown): void {
      send({ method, ...(params !== undefined && { params }) });
    },
  };

  const reply = (id: string | number, asked: Heard) =>
    Effect.matchCause(asked, {
      onSuccess: (result) => send({ id, result }),
      onFailure: (cause) => {
        const [first] = cause.reasons;
        const error = first?._tag === "Fail" ? first.error.message : "This did not work.";
        send({ id, error: { code: -32000, message: error } });
      },
    });
  const receive = (line: string) =>
    Effect.suspend(() => {
      const said = Result.getOrUndefined(message(jsonIn(line)));
      if (!said) return Effect.void; // A stray log line.
      if ("method" in said) {
        if (!("id" in said))
          return Effect.fromResult(peer.onNotification(said.method, said.params));
        // At once, so that two questions are shown in their order.
        return Effect.forkIn(reply(said.id, peer.onRequest(said.method, said.params)), scope, {
          startImmediately: true,
        });
      }
      const call = calls.get(said.id);
      if (!call) return Effect.void;
      return "error" in said
        ? Deferred.fail(call, new ProgramRefused(said.error))
        : Deferred.succeed(call, said.result);
    });
  const over = Effect.sync(() => {
    isOver = true;
    input.destroy();
    for (const call of calls.values()) Deferred.doneUnsafe(call, Exit.fail(gone()));
    calls.clear();
    Deferred.doneUnsafe(closed, Exit.void);
  });
  // Also when it is no longer listened to, so that no call waits for ever.
  yield* Effect.addFinalizer(() => over);
  /** All of them, also after one that nobody can read: the end of a turn may be among them. */
  const receiveAll = Effect.fnUntraced(function* (lines: string[]) {
    const all = yield* Effect.forEach(lines, (line) => Effect.result(receive(line)), {
      concurrency: 1,
    });
    for (const one of all) yield* Effect.fromResult(one);
  });
  yield* Stream.runForEach(linesOf(input), receiveAll).pipe(
    // What a program says must not end the server. It ends the program.
    Effect.tapError((error) =>
      error._tag === "ProgramEnded"
        ? Effect.void
        : Effect.logError("A harness sent something unexpected.", error),
    ),
    Effect.exit,
    Effect.andThen(over),
    Effect.forkScoped,
  );
  return peer;
});
export type Peer = Effect.Success<ReturnType<typeof makePeer>>;

/** With a program that we started. It is heard until it is gone. */
export const peerOf = ({ stdin, stdout, stderr, listening }: Program) => {
  stderr.resume();
  return Scope.provide(makePeer(stdout, stdin), listening);
};
