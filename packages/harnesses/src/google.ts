import type { FailureCode, TurnResult } from "@levanify/harness-core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { client } from "./wire.ts";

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

/** The names of a server's tools, or nothing when it does not answer. */
export async function toolsOf(url: string): Promise<string[] | undefined> {
  const asker = new Client(client);
  try {
    await asker.connect(new StreamableHTTPClientTransport(new URL(url)), { timeout: 10_000 });
    const { tools } = await asker.listTools(undefined, { timeout: 10_000 });
    return tools.map(({ name }) => name);
  } catch {
    return undefined;
  } finally {
    await asker.close();
  }
}

export const tooLong = (harness: string): TurnResult => ({
  status: "failed",
  code: "harness",
  message: `${harness} reached its limit for one turn.`,
});
