import type { Readable, Writable } from "node:stream";
import {
  type Harness,
  type HarnessId,
  type HarnessSession,
  type Item,
  type Prompt,
  type Request,
  SessionLost,
  type SessionOptions,
  type TurnContext,
  type TurnOutcome,
} from "@levanify/harness-core";
import { z } from "zod";
import { antigravityHarness } from "../antigravity.ts";
import { claudeHarness } from "../claude.ts";
import { codexHarness } from "../codex.ts";
import { RpcPeer } from "../json-rpc.ts";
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

const accepts = {
  claude: claudeHarness().accepts,
  codex: codexHarness().accepts,
  antigravity: antigravityHarness().accepts,
};

/** The same harness, with its process inside a sandbox. */
export function sandboxed(id: HarnessId, sandbox: Sandbox): Harness {
  return {
    id,
    accepts: accepts[id].filter((type) => type !== "login"),
    start: (options) => SandboxedSession.start(id, sandbox, options),
  };
}

class SandboxedSession implements HarnessSession {
  readonly id: string;
  readonly #peer: RpcPeer;
  readonly #stop: () => Promise<void>;

  static async start(harness: HarnessId, sandbox: Sandbox, options: SessionOptions) {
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
    try {
      const started = Started.parse(
        await peer.call("start", { harness, options: { ...options, workspace, home } }),
      );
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
      if (method !== "ask" || !this.#turn) throw new Error(`Unexpected: ${method}`);
      return this.#turn.ask(RequestShape.parse(params.request));
    };
  }

  async run(prompt: Prompt, turn: TurnContext): Promise<TurnOutcome> {
    this.#turn = turn;
    try {
      return Outcome.parse(await this.#peer.call("run", { prompt }));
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
    const heard = Heard.safeParse({ method, params });
    if (!heard.success || !this.#turn) return;
    const { data } = heard;
    switch (data.method) {
      case "item.started":
        this.#turn.start(data.params.item);
        break;
      case "item.delta":
        this.#turn.delta(data.params.itemId, data.params.delta);
        break;
      case "item.completed":
        this.#turn.complete(data.params.item, data.params.status);
        break;
      case "notice":
        this.#turn.notice(data.params.message);
        break;
    }
  }
}

const Started = z.union([z.object({ id: z.string() }), z.object({ lost: z.literal(true) })]);
const Kind = z.enum(["command", "edit", "mcp", "other"]);
const ItemShape: z.ZodType<Item> = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"),
    id: z.string(),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
  }),
  z.object({ type: z.literal("reasoning"), id: z.string(), text: z.string() }),
  z.object({
    type: z.literal("tool"),
    id: z.string(),
    kind: Kind,
    name: z.string(),
    server: z.string().optional(),
    input: z.unknown(),
    output: z.string().optional(),
  }),
]);
const RequestShape: z.ZodType<Request> = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("approval"),
    id: z.string(),
    title: z.string(),
    kind: Kind,
    name: z.string(),
    server: z.string().optional(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal("question"),
    id: z.string(),
    questions: z.array(
      z.object({
        id: z.string(),
        text: z.string(),
        multiple: z.boolean(),
        options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
      }),
    ),
  }),
]);
const Heard = z.discriminatedUnion("method", [
  z.object({ method: z.literal("item.started"), params: z.object({ item: ItemShape }) }),
  z.object({
    method: z.literal("item.delta"),
    params: z.object({ itemId: z.string(), delta: z.string() }),
  }),
  z.object({
    method: z.literal("item.completed"),
    params: z.object({
      item: ItemShape,
      status: z.enum(["completed", "failed", "declined", "interrupted"]),
    }),
  }),
  z.object({ method: z.literal("notice"), params: z.object({ message: z.string() }) }),
]);
const Outcome: z.ZodType<TurnOutcome> = z.object({
  result: z.discriminatedUnion("status", [
    z.object({ status: z.literal("completed") }),
    z.object({ status: z.literal("interrupted") }),
    z.object({
      status: z.literal("failed"),
      code: z.enum([
        "auth",
        "rate_limit",
        "usage_limit",
        "context_overflow",
        "invalid_request",
        "timeout",
        "provider",
        "harness",
      ]),
      message: z.string(),
    }),
  ]),
  usage: z
    .object({
      inputTokens: z.number(),
      cachedInputTokens: z.number(),
      outputTokens: z.number(),
      costUsd: z.number().optional(),
    })
    .nullable(),
});
