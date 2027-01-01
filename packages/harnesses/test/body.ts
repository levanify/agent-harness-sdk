import type { IncomingMessage } from "node:http";

/** What a request sends. Nothing when its sender has left halfway, as a harness does that is stopped. */
export async function bodyOf(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of request) chunks.push(chunk);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ECONNRESET") return undefined;
    throw error;
  }
  return Buffer.concat(chunks).toString();
}
