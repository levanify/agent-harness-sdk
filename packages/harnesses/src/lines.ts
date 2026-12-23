import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/** No honest message comes near this. Without a limit, one endless line would fill the memory. */
const MAX_LINE = 64 * 1024 * 1024;

/** Calls back for each line. Resolves when the stream is over. */
export function readLines(input: Readable, onLine: (line: string) => void): Promise<void> {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let length = 0;
  return new Promise((resolve) => {
    input.on("data", (chunk: Buffer) => {
      const [first = "", ...rest] = decoder.write(chunk).split("\n");
      parts.push(first);
      length += first.length;
      for (const next of rest) {
        const line = parts.join("");
        parts = [next];
        length = next.length;
        if (line.trim()) onLine(line);
      }
      if (length > MAX_LINE) input.destroy();
    });
    input.on("close", () => resolve());
    input.on("error", () => resolve());
  });
}
