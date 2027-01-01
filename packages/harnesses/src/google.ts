/** What both of Google's programs have in common. */
import { type FailureCode, PartFailed, type TurnResult } from "@levanify/harness-core/effect";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { client } from "./words.ts";

const badKey: [FailureCode, string] = ["auth", "Google did not accept the key or login."];
const known: Record<string, [FailureCode, string]> = {
  UNAUTHENTICATED: badKey,
  PERMISSION_DENIED: badKey,
  NOT_FOUND: ["invalid_request", "This key cannot use the model, or it does not exist."],
  RESOURCE_EXHAUSTED: ["rate_limit", "Google's rate limit or quota was reached. Try again later."],
  INVALID_ARGUMENT: ["invalid_request", "Google refused the request."],
};

/** Without a code, reads it from the text: "Error 400, Message: ..., Status: INVALID_ARGUMENT". */
export function failureFrom(error: string, errorCode?: string): TurnResult {
  const code = errorCode || (/Status: (\w+)/.exec(error)?.[1] ?? "");
  const [failure, message] = /API key/i.test(error)
    ? badKey
    : (known[code] ?? ["provider", "Google could not answer. Try again shortly."]);
  return { status: "failed", code: failure, message };
}

const timeout = 10_000;
const ask = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new PartFailed({ part: "harness", cause }) });
/** The names of a server's tools, or nothing when it does not answer. */
export const toolsOf = (url: string): Effect.Effect<string[] | undefined> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Client(client)),
    (asker) =>
      ask((signal) =>
        asker
          .connect(new StreamableHTTPClientTransport(new URL(url)), { timeout, signal })
          .then(() => asker.listTools(undefined, { timeout, signal })),
      ),
    (asker) => Effect.exit(ask(() => asker.close())),
  ).pipe(
    Effect.match({
      onSuccess: ({ tools }) => tools.map(({ name }) => name),
      onFailure: () => undefined,
    }),
  );

export const tooLong = (harness: string): TurnResult => ({
  status: "failed",
  code: "harness",
  message: `${harness} reached its limit for one turn.`,
});
