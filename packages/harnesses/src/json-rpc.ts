import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { readLines } from "./lines.ts";

const Id = z.union([z.string(), z.number()]);
const params = z.unknown().optional();
/** The first that fits. Whatever else has an id is an answer, so that no call waits for ever. */
const Message = z.union([
  z.object({ id: Id, method: z.string(), params }),
  z.object({ method: z.string(), params }),
  z.object({ id: Id, error: z.object({ code: z.number(), message: z.string() }) }),
  z.object({ id: Id, result: z.unknown().optional() }),
]);

export class RpcError extends Error {
  readonly code: number;
  constructor({ code, message }: { code: number; message: string }) {
    super(message);
    this.code = code;
  }
}

/** JSON-RPC over lines, both ways. */
export class RpcPeer {
  readonly #calls = new Map<
    string | number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  #next = 1;
  #over = false;
  readonly closed: Promise<void>;
  onNotification: (method: string, params: unknown) => void = () => {};
  /** Its result is the reply; a throw becomes an error reply. */
  onRequest: (method: string, params: unknown) => Promise<unknown> = async (method) => {
    throw new Error(`Unsupported: ${method}`);
  };

  readonly #output: Writable;
  constructor(input: Readable, output: Writable) {
    this.#output = output;
    output.on("error", () => {});
    this.closed = readLines(input, (line) => {
      try {
        this.#receive(line);
      } catch (error) {
        // What a process says must not end the server. It ends the process.
        console.error("A harness sent something unexpected.", error);
        input.destroy();
      }
    }).then(() => {
      this.#over = true;
      for (const call of this.#calls.values()) call.reject(new Error("The harness process ended."));
      this.#calls.clear();
    });
  }

  call(method: string, params: unknown): Promise<unknown>;
  /** `result` is what we need of the answer. */
  call<T>(method: string, params: unknown, result: z.ZodType<T>): Promise<T>;
  async call(method: string, params: unknown, result?: z.ZodType): Promise<unknown> {
    if (this.#over) throw new Error("The harness process ended.");
    const id = this.#next++;
    const answer = await new Promise((resolve, reject) => {
      this.#calls.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
    return result ? result.parse(answer) : answer;
  }

  notify(method: string, params?: unknown): void {
    this.#send({ method, ...(params !== undefined && { params }) });
  }

  #send(message: object): void {
    if (this.#output.writable)
      this.#output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  #receive(line: string): void {
    const message = Message.safeParse(jsonIn(line)).data;
    if (!message) return; // A stray log line.
    if ("method" in message) {
      const { method, params } = message;
      if ("id" in message) {
        const { id } = message;
        this.onRequest(method, params).then(
          (result) => this.#send({ id, result }),
          (error: Error) => this.#send({ id, error: { code: -32000, message: error.message } }),
        );
      } else this.onNotification(method, params);
    } else {
      const call = this.#calls.get(message.id);
      this.#calls.delete(message.id);
      if ("error" in message) call?.reject(new RpcError(message.error));
      else call?.resolve(message.result);
    }
  }
}

function jsonIn(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
