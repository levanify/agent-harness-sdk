/** The client for programs on Effect: the same calls, whose failures are values and whose events are a stream. */
import { Context, Effect, Layer, Schema, Stream } from "effect";
import {
  type ClientOptions,
  createHarnessClient,
  either,
  type HarnessClient,
  HarnessClientError,
} from "./requests.ts";

/** The server refused. `message` says what is wrong and what to do next. */
export class CallRefused extends Schema.TaggedError<
  CallRefused,
  { readonly brand: unique symbol }
>()("CallRefused", { code: Schema.String, message: Schema.String, status: Schema.Finite }) {}
/** No whole answer came. What was asked may have been done all the same. */
export class NoAnswer extends Schema.TaggedError<NoAnswer, { readonly brand: unique symbol }>()(
  "NoAnswer",
  { message: Schema.String, cause: Schema.Defect() },
) {}

const failed = (cause: unknown) =>
  cause instanceof HarnessClientError
    ? new CallRefused({ code: cause.code, message: cause.message, status: cause.status })
    : new NoAnswer({ message: "The server did not answer.", cause });

export const makeHarnessClient = (options: ClientOptions) => {
  /** Whoever stops waiting for an answer also ends the request. */
  const ask =
    <A extends unknown[], T>(call: (client: HarnessClient) => (...input: A) => Promise<T>) =>
    (...input: A) =>
      Effect.tryPromise({
        try: (stopped) => {
          const signal = either(options.signal, stopped) ?? stopped;
          return call(createHarnessClient({ ...options, signal }))(...input);
        },
        catch: failed,
      });
  return {
    me: ask((client) => client.me),
    models: ask((client) => client.models),
    keys: ask((client) => client.keys),
    putKey: ask((client) => client.putKey),
    removeKey: ask((client) => client.removeKey),
    connections: ask((client) => client.connections),
    putConnection: ask((client) => client.putConnection),
    removeConnection: ask((client) => client.removeConnection),
    products: ask((client) => client.products),
    conversations: ask((client) => client.conversations),
    createConversation: ask((client) => client.createConversation),
    conversation: ask((client) => client.conversation),
    updateConversation: ask((client) => client.updateConversation),
    deleteConversation: ask((client) => client.deleteConversation),
    send: ask((client) => client.send),
    answer: ask((client) => client.answer),
    image: ask((client) => client.image),
    interrupt: ask((client) => client.interrupt),

    /** Everything after `after`, then live. Reconnects by itself, without gaps or repeats. */
    events: (id: string, { after = 0 }: { after?: number } = {}) =>
      Stream.unwrap(
        Effect.map(
          // Whoever stops listening does not wait for the next event, or for the next try.
          Effect.acquireRelease(
            Effect.sync(() => new AbortController()),
            (stopping) => Effect.sync(() => stopping.abort()),
          ),
          ({ signal }) =>
            Stream.fromAsyncIterable(
              createHarnessClient(options).events(id, { after, signal }),
              failed,
            ),
        ),
      ),
  };
};

/** The client as a service. */
export class Harness extends Context.Service<Harness, ReturnType<typeof makeHarnessClient>>()(
  "@levanify/harness-client/Harness",
) {
  static readonly layer = (options: ClientOptions) =>
    Layer.succeed(Harness, makeHarnessClient(options));
}
