import type { Readable, Writable } from "node:stream";
import {
  type Harness,
  type HarnessId,
  type HarnessSession,
  type Prompt,
  SessionLost,
  type SessionOptions,
  type TurnContext,
  TurnOutcome,
} from "@levanify/harness-core";
import { RpcPeer } from "../json-rpc.ts";
import { harnesses } from "../registry.ts";
import { fromWorker, of, Started, workerAsks } from "./protocol.ts";
import { serveTunnel } from "./tunnel.ts";

/**
 * Anywhere that can run the worker image and keep its stdin and stdout open: Docker here, a hosted
 * sandbox elsewhere. It needs no network, and never holds a real key.
 */
export interface Sandbox {
  /** Starts the worker with these two folders, as `Folders` named them, and nothing else. */
  start(folders: { workspace: string; home: string }): Promise<SandboxProcess>;
}

export type SandboxProcess = {
  stdin: Writable;
  stdout: Readable;
  /** Where the folders are, seen from inside. */
  workspace: string;
  home: string;
  /** Ends everything in it. */
  stop(): Promise<void>;
};

/** The same harness, with its process inside a sandbox. */
export function sandboxed(id: HarnessId, sandbox: Sandbox): Harness {
  return {
    id,
    accepts: harnesses[id].create({ isolated: true }).accepts.filter((type) => type !== "login"),
    start: (options, signal) => SandboxedSession.start(id, sandbox, options, signal),
  };
}

class SandboxedSession implements HarnessSession {
  readonly id: string;
  readonly #peer: RpcPeer;
  readonly #stop: () => Promise<void>;

  static async start(
    harness: HarnessId,
    sandbox: Sandbox,
    options: SessionOptions,
    signal?: AbortSignal,
  ) {
    const { access } = options;
    if (access.type !== "api") throw new Error("A sandbox cannot use this machine's login.");
    const { stdin, stdout, workspace, home, stop } = await sandbox.start(options);
    const peer = new RpcPeer(stdout, stdin);
    const tunnel = serveTunnel(peer, stdin, new URL("./", access.baseUrl));
    const end = async () => {
      tunnel.close();
      await stop();
    };
    peer.onNotification = (method, params) => {
      if (method.startsWith("http.")) tunnel.receive(method, params);
    };
    // Nobody waits for it any more. The call below then fails.
    signal?.addEventListener("abort", () => void stop(), { once: true });
    try {
      signal?.throwIfAborted();
      const inside = { harness, options: { ...options, workspace, home } };
      const started = await peer.call("start", inside, Started);
      if ("lost" in started) throw new SessionLost();
      return new SandboxedSession(started.id, peer, tunnel.receive, end);
    } catch (error) {
      await end();
      throw error;
    }
  }

  #turn: TurnContext | undefined;

  private constructor(
    id: string,
    peer: RpcPeer,
    http: ReturnType<typeof serveTunnel>["receive"],
    stop: () => Promise<void>,
  ) {
    this.id = id;
    this.#peer = peer;
    this.#stop = stop;
    peer.onNotification = (method, params) => {
      if (method.startsWith("http.")) http(method, params);
      else this.#hear(method, params);
    };
    peer.onRequest = async (method, params) => {
      const asked = workerAsks(method, params);
      if (!asked || !this.#turn) throw new Error(`Unexpected: ${method}`);
      return asked.type === "approve"
        ? this.#turn.approve(asked.value.call, asked.value.reason)
        : this.#turn.question(asked.value.questions);
    };
  }

  async run(prompt: Prompt, turn: TurnContext): Promise<TurnOutcome> {
    this.#turn = turn;
    try {
      return await this.#peer.call("run", { prompt }, of(TurnOutcome));
    } finally {
      this.#turn = undefined;
    }
  }

  async interrupt(): Promise<void> {
    await this.#peer.call("interrupt", {});
  }

  async close(): Promise<void> {
    // Lets the harness write its session down first.
    const saved = this.#peer.call("close", {}).catch(() => {});
    await Promise.race([saved, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    await this.#stop();
  }

  /** What a model's commands can forge in there is at most the shape of its own conversation. */
  #hear(method: string, params: unknown): void {
    const heard = fromWorker(method, params);
    switch (heard?.type) {
      case "item.started":
        this.#turn?.start(heard.value.item);
        break;
      case "item.delta":
        this.#turn?.delta(heard.value.itemId, heard.value.delta);
        break;
      case "item.completed":
        this.#turn?.complete(heard.value.item, heard.value.status);
        break;
      case "notice":
        this.#turn?.notice(heard.value.message);
        break;
      case undefined:
    }
  }
}
