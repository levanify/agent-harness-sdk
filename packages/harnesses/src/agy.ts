import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Harness,
  type HarnessSession,
  type Prompt,
  type Question,
  SessionLost,
  type SessionOptions,
  type ToolKind,
  type TurnContext,
  type TurnOutcome,
  type Usage,
} from "@levanify/harness-core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { failureFrom } from "./antigravity.ts";
import { RpcError, RpcPeer } from "./json-rpc.ts";
import { baseEnv, endGroup, loginEnv, spawnGroup } from "./process.ts";

// biome-ignore lint/suspicious/noExplicitAny: shapes of the Agent Client Protocol, as agy sends them.
type Json = any;
type ToolItem = {
  type: "tool";
  id: string;
  kind: ToolKind;
  name: string;
  server?: string;
  input: Json;
};

/** What agy adds to a tool's own arguments, for its own screen. */
const AGY_ARGUMENTS = new Set(["toolSummary", "toolAction"]);

/**
 * Antigravity through its command line program, `agy acp`. It is the only way to use a Google login:
 * the program that `antigravityHarness` drives takes only keys. One person's login may serve that
 * person alone, and only through Google's own unchanged program, which is what this runs.
 */
export function agyHarness(command = "agy"): Harness {
  return {
    id: "antigravity",
    accepts: ["gemini", "login"],
    start: (options) => AgySession.start(options, command),
  };
}

class AgySession implements HarnessSession {
  readonly id: string;
  readonly #peer: RpcPeer;
  readonly #child: ReturnType<typeof spawnGroup>;
  readonly #options: SessionOptions;
  #turn: { context: TurnContext; reader: AgyReader } | undefined;

  static async start(options: SessionOptions, command: string): Promise<HarnessSession> {
    const { access, workspace, instructions } = options;
    const servers = options.mcpServers.map(({ name, url }) => ({ name, url }));
    // Its own folder, so that the user's skills, servers and history stay out. The login is in the
    // system's keychain and still works.
    const folder = join(options.home, "agy");
    const settings = join(folder, "antigravity-cli");
    const agents = join(folder, "config", "agents");
    await Promise.all([mkdir(settings, { recursive: true }), mkdir(agents, { recursive: true })]);
    await writeFile(
      join(settings, "settings.json"),
      JSON.stringify(access.type === "api" ? { modelProvider: "gemini" } : {}),
    );
    const described = await Promise.all(
      servers.map(async (server) => ({ ...server, tools: await eager(server.url) })),
    );
    // Rules in its settings do not keep it from its shell; an agent with a list of tools does. It
    // must have `read_file` for what it writes down itself. The rest needs permission, refused below.
    const restricted = options.tools === "mcp";
    await writeFile(join(agents, "chat.md"), agentFile(described));

    const child = spawnGroup(
      command,
      ["acp", `--gemini-dir=${folder}`, ...(restricted ? ["--agent", "chat"] : [])],
      workspace,
      access.type === "login"
        ? loginEnv()
        : {
            ...baseEnv(options.home),
            GEMINI_API_KEY: "gateway",
            GOOGLE_GEMINI_BASE_URL: access.baseUrl,
          },
    );
    child.stderr.resume();
    const missing = new Promise<never>((_, reject) => {
      child.once("error", () =>
        reject(new Error("Antigravity's `agy` is not installed. Install it and sign in once.")),
      );
    });
    const peer = new RpcPeer(child.stdout, child.stdin);
    const open = async () => {
      await peer.call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "agent-harness-sdk", version: "0.1.0" },
      });
      const session = {
        cwd: workspace,
        mcpServers: servers.map((one) => ({ type: "http", headers: [], ...one })),
        ...(instructions && {
          _meta: { antigravity: { systemPrompt: { append: instructions } } },
        }),
      };
      const sessionId: string = options.resume
        ? await peer
            .call("session/resume", { ...session, sessionId: options.resume })
            .then(() => options.resume)
            .catch((error: unknown) => {
              // It has several errors for a session it cannot read. A new one works in every case.
              throw error instanceof RpcError ? new SessionLost() : error;
            })
        : (await peer.call("session/new", session)).sessionId;
      const set = (configId: string, value: string) =>
        peer.call("session/set_config_option", { sessionId, configId, value });
      await set("model", options.model);
      if (options.effort) await set("thought_level", options.effort);
      return sessionId;
    };
    try {
      return new AgySession(await Promise.race([open(), missing]), peer, child, options);
    } catch (error) {
      await endGroup(child);
      throw error;
    }
  }

  private constructor(
    id: string,
    peer: RpcPeer,
    child: ReturnType<typeof spawnGroup>,
    options: SessionOptions,
  ) {
    this.id = id;
    this.#peer = peer;
    this.#child = child;
    this.#options = options;
    peer.onNotification = (method, params) => {
      if (method === "session/update") this.#turn?.reader.read(params.update);
    };
    peer.onRequest = async (method, params) => {
      if (method === "session/request_permission") return this.#decide(params);
      if (method === "elicitation/create") return this.#question(params);
      throw new Error(`Unsupported: ${method}`);
    };
  }

  async run({ text, images }: Prompt, context: TurnContext): Promise<TurnOutcome> {
    const names = this.#options.mcpServers.map(({ name }) => name);
    const reader = new AgyReader(context, names);
    this.#turn = { context, reader };
    try {
      const { stopReason, usage } = await this.#peer.call("session/prompt", {
        sessionId: this.id,
        prompt: [
          ...images.map(({ mediaType, data }) => ({ type: "image", mimeType: mediaType, data })),
          ...(text ? [{ type: "text", text }] : []),
        ],
      });
      return reader.end(stopReason, usage);
    } catch (error) {
      if (error instanceof RpcError) {
        return { result: failureFrom(error.message), usage: null };
      }
      const message = "Antigravity stopped unexpectedly. Try again.";
      return { result: { status: "failed", code: "harness", message }, usage: null };
    } finally {
      this.#turn = undefined;
    }
  }

  async interrupt(): Promise<void> {
    this.#peer.notify("session/cancel", { sessionId: this.id });
  }

  close(): Promise<void> {
    return endGroup(this.#child);
  }

  async #decide({ toolCall, options }: Json): Promise<Json> {
    const turn = this.#turn;
    if (!turn) return { outcome: { outcome: "cancelled" } };
    const { type: _, id, ...tool } = turn.reader.toolFrom(toolCall);
    let allowed = false;
    if (tool.kind === "mcp" || this.#options.tools === "workspace") {
      const answer = await turn.context
        .ask({
          type: "approval",
          id: crypto.randomUUID(),
          title: tool.server ? `Use ${tool.name} from ${tool.server}` : `Use ${tool.name}`,
          ...tool,
        })
        .catch(() => undefined);
      if (!answer) return { outcome: { outcome: "cancelled" } };
      allowed = answer.type === "approval" && answer.decision !== "deny";
    }
    if (!allowed) turn.reader.declined(id);
    const wanted = allowed ? "allow_once" : "reject_once";
    const { optionId } = options.find(({ kind }: Json) => kind === wanted);
    return { outcome: { outcome: "selected", optionId } };
  }

  /** Each question is a field of a form, with a second field for an answer of one's own. */
  async #question({ requestedSchema }: Json): Promise<Json> {
    const fields: [string, Json][] = Object.entries(requestedSchema?.properties ?? {});
    const choices = (field: Json): Json[] =>
      field.oneOf ?? field.items?.anyOf ?? field.items?.oneOf ?? [];
    const asked = fields.filter(([id]) => !id.endsWith("_other"));
    const questions: Question[] = asked.map(([id, field]) => ({
      id,
      text: field.title ?? field.description ?? "",
      multiple: field.type === "array",
      options: choices(field).map(({ title, const: value }) => ({ label: title ?? value })),
    }));
    const answer = await this.#turn?.context
      .ask({ type: "question", id: crypto.randomUUID(), questions })
      .catch(() => undefined);
    if (answer?.type !== "question") return { action: "cancel" };
    const content: Record<string, string | string[]> = {};
    for (const [id, field] of asked) {
      const given = answer.answers[id] ?? [];
      const known = choices(field).filter((choice) => given.includes(choice.title ?? choice.const));
      const own = given.filter((text) => !known.some((one) => (one.title ?? one.const) === text));
      const values = known.map((choice) => choice.const);
      if (values.length > 0) content[id] = field.type === "array" ? values : values[0];
      if (own.length > 0) content[choices(field).length > 0 ? `${id}_other` : id] = own.join(", ");
    }
    return { action: "accept", content };
  }
}

/** Where it keeps the descriptions of MCP tools, inside the folder that we give it. */
const OWN_NOTES = "/agy/antigravity-cli/mcp/";

/** Translates one turn. */
class AgyReader {
  readonly #context: TurnContext;
  readonly #servers: readonly string[];
  readonly #tools = new Map<string, ToolItem>();
  readonly #declined = new Set<string>();
  #open: { type: "message" | "reasoning"; id: string; text: string } | undefined;
  #error: string | undefined;

  constructor(context: TurnContext, servers: readonly string[]) {
    this.#context = context;
    this.#servers = servers;
  }

  read(update: Json): void {
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
        this.#text("message", update.content?.text);
        break;
      case "agent_thought_chunk":
        this.#text("reasoning", update.content?.text);
        break;
      case "tool_call":
      case "tool_call_update":
        this.#tool(update);
    }
  }

  declined(callId: string): void {
    this.#declined.add(callId);
  }

  end(stopReason: string, usage: Json): TurnOutcome {
    this.#close();
    if (stopReason === "cancelled") return { result: { status: "interrupted" }, usage: null };
    if (this.#error) return { result: failureFrom(this.#error), usage: null };
    if (stopReason !== "end_turn") {
      const message = "Antigravity reached its limit for one turn.";
      return { result: { status: "failed", code: "harness", message }, usage: usageOf(usage) };
    }
    return { result: { status: "completed" }, usage: usageOf(usage) };
  }

  /** MCP tools come under their own name, or as arguments of one tool that calls them. */
  toolFrom({ toolCallId: id, name = "", rawInput }: Json): ToolItem {
    if (name === "call_mcp_tool") {
      const { ServerName: server, ToolName, Arguments: input } = rawInput ?? {};
      return { type: "tool", id, kind: "mcp", name: ToolName, server, input };
    }
    const input = Object.fromEntries(
      Object.entries(rawInput ?? {}).filter(([key]) => !AGY_ARGUMENTS.has(key)),
    );
    const server = this.#servers
      .filter((one) => name.startsWith(`mcp_${one}_`))
      .sort((a, b) => b.length - a.length)[0];
    if (server) {
      const own = name.slice(`mcp_${server}_`.length);
      return { type: "tool", id, kind: "mcp", name: own, server, input };
    }
    const kind =
      name === "run_command"
        ? "command"
        : name === "write_file" || name === "edit_file"
          ? "edit"
          : "other";
    return { type: "tool", id, kind, name, input };
  }

  #tool(update: Json): void {
    this.#close();
    const { toolCallId: id, status, rawOutput } = update;
    let item = this.#tools.get(id);
    if (!item) {
      item = this.toolFrom(update);
      // It looks up how to call an MCP tool in files that it wrote itself. Nobody asked for that.
      if (item.name === "read_file" && String(update.rawInput?.Path).includes(OWN_NOTES)) return;
      this.#tools.set(id, item);
      this.#context.start(item);
    }
    if (status !== "completed" && status !== "failed") return;
    const output: string | undefined =
      typeof rawOutput === "string"
        ? rawOutput
        : (rawOutput?.output ?? update.content?.[0]?.content?.text);
    this.#context.complete(
      { ...item, ...(output && { output }) },
      this.#declined.has(id)
        ? "declined"
        : status === "failed" || rawOutput?.exit_code
          ? "failed"
          : "completed",
    );
  }

  #text(type: "message" | "reasoning", delta: string | undefined): void {
    if (!delta) return;
    // It reports an error of the model as a message from the model.
    if (type === "message" && /^\s*⚠ .*error/.test(delta)) {
      this.#error = delta;
      return;
    }
    if (this.#open?.type !== type) {
      this.#close();
      this.#open = { type, id: crypto.randomUUID(), text: "" };
      this.#context.start(itemFrom(this.#open));
    }
    this.#open.text += delta;
    this.#context.delta(this.#open.id, delta);
  }

  #close(): void {
    if (this.#open) this.#context.complete(itemFrom(this.#open), "completed");
    this.#open = undefined;
  }
}

const itemFrom = ({
  type,
  id,
  text,
}: {
  type: "message" | "reasoning";
  id: string;
  text: string;
}) => (type === "message" ? { type, id, role: "assistant" as const, text } : { type, id, text });

function usageOf(usage: Json): Usage | null {
  if (!usage) return null;
  return {
    inputTokens: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0),
    cachedInputTokens: usage.cachedReadTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  };
}

type Eager = Record<string, { eager: true }>;

/**
 * Every tool of a server, marked to be offered as a tool of its own. Otherwise the model has one tool
 * to call all others with, whose arguments nothing describes, and Gemini then leaves out large ones.
 */
async function eager(url: string): Promise<Eager> {
  const client = new Client({ name: "agent-harness-sdk", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)), { timeout: 10_000 });
    const { tools } = await client.listTools(undefined, { timeout: 10_000 });
    return Object.fromEntries(tools.map(({ name }) => [name, { eager: true }]));
  } catch {
    // Antigravity asks the server again itself, and carries on without one that does not answer.
    return {};
  } finally {
    await client.close();
  }
}

/**
 * YAML that is also JSON, so that nothing in a name or address needs care. It must be exactly right:
 * with one unknown shape in it, agy ignores the whole file and offers all of its own tools.
 */
function agentFile(servers: { name: string; url: string; tools: Eager }[]): string {
  return `---
name: chat
description: Talks with a person and uses the connected servers.
tools: ["ask_question", "read_file"]
mcpServers: ${JSON.stringify(servers)}
---
You are a helpful assistant. You work through the tools of the connected MCP servers.
`;
}
