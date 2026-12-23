import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** Calls back for each line. Resolves when the stream is over. */
export function readLines(input: Readable, onLine: (line: string) => void): Promise<void> {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  return new Promise((resolve) => {
    input.on("data", (chunk: Buffer) => {
      const [first = "", ...rest] = decoder.write(chunk).split("\n");
      parts.push(first);
      for (const next of rest) {
        const line = parts.join("");
        parts = [next];
        if (line.trim()) onLine(line);
      }
    });
    input.on("close", () => resolve());
    input.on("error", () => resolve());
  });
}
