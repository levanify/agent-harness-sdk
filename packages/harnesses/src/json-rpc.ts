import type { Readable, Writable } from "node:stream";
import { readLines } from "./lines.ts";

// biome-ignore lint/suspicious/noExplicitAny: message shapes are checked by the adapter that knows them.
type Json = any;

export class RpcError extends Error {
  readonly code: number;
  readonly data: Json;
  constructor({ code, message, data }: { code: number; message: string; data?: Json }) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** JSON-RPC over lines, both ways. */
export class RpcPeer {
  readonly #calls = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  #next = 1;
  #over = false;
  readonly closed: Promise<void>;
  onNotification: (method: string, params: Json) => void = () => {};
  /** Its result is the reply; a throw becomes an error reply. */
  onRequest: (method: string, params: Json) => Promise<unknown> = async (method) => {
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

  call(method: string, params: unknown): Promise<Json> {
    if (this.#over) return Promise.reject(new Error("The harness process ended."));
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#calls.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.#send({ method, ...(params !== undefined && { params }) });
  }

  #send(message: object): void {
    if (this.#output.writable)
      this.#output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  #receive(line: string): void {
    let message: Json;
    try {
      message = JSON.parse(line);
    } catch {
      return; // A stray log line.
    }
    if (typeof message !== "object" || message === null) return;
    if (message.method !== undefined && message.id !== undefined) {
      this.onRequest(message.method, message.params).then(
        (result) => this.#send({ id: message.id, result }),
        (error: Error) =>
          this.#send({ id: message.id, error: { code: -32000, message: error.message } }),
      );
    } else if (message.method !== undefined) this.onNotification(message.method, message.params);
    else {
      const call = this.#calls.get(message.id);
      this.#calls.delete(message.id);
      if (message.error) call?.reject(new RpcError(message.error));
      else call?.resolve(message.result);
    }
  }
}
