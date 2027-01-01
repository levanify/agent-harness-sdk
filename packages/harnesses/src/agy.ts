import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Harness,
  type HarnessSession,
  type Prompt,
  SessionLost,
  type SessionOptions,
  type ToolCall,
  type ToolItem,
  type TurnContext,
  type TurnOutcome,
  type Usage,
} from "@levanify/harness-core";
import {
  type Asked,
  Ended,
  type Field,
  request,
  Started,
  ThroughOne,
  type Tokens,
  type ToolCall as Told,
  type ToolUpdate,
  type Update,
  Updated,
  update,
} from "./agy-protocol.ts";
import { failureFrom, tooLong, toolsOf } from "./google.ts";
import { RpcError, RpcPeer } from "./json-rpc.ts";
import { baseEnv, endGroup, endWith, loginEnv, spawnGroup } from "./process.ts";
import { client, crashed, noServer } from "./wire.ts";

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
    start: (options, signal) => AgySession.start(options, command, signal),
  };
}

class AgySession implements HarnessSession {
  readonly id: string;
  readonly #peer: RpcPeer;
  readonly #child: ReturnType<typeof spawnGroup>;
  readonly #options: SessionOptions;
  #turn: { context: TurnContext; reader: AgyReader } | undefined;
  /** Servers it could not reach. It does not try again until it is started again. */
  readonly #missing: readonly string[];

  static async start(
    options: SessionOptions,
    command: string,
    signal?: AbortSignal,
  ): Promise<HarnessSession> {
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
    // Every tool is marked to be offered as a tool of its own. Otherwise the model has one tool to
    // call all others with, whose arguments nothing describes, and Gemini then leaves out large ones.
    const missing: string[] = [];
    const described = await Promise.all(
      servers.map(async (server) => {
        const names = await toolsOf(server.url);
        if (!names) missing.push(server.name);
        const eager = (names ?? []).map((name) => [name, { eager: true as const }]);
        return { ...server, tools: Object.fromEntries(eager) };
      }),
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
    endWith(signal, child);
    const absent = new Promise<never>((_, reject) => {
      child.once("error", () =>
        reject(new Error("Antigravity's `agy` is not installed. Install it and sign in once.")),
      );
    });
    const peer = new RpcPeer(child.stdout, child.stdin);
    const open = async () => {
      await peer.call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: client,
      });
      const session = {
        cwd: workspace,
        mcpServers: servers.map((one) => ({ type: "http", headers: [], ...one })),
        ...(instructions && {
          _meta: { antigravity: { systemPrompt: { append: instructions } } },
        }),
      };
      const { resume } = options;
      const sessionId = resume ?? (await peer.call("session/new", session, Started)).sessionId;
      if (resume) {
        await peer.call("session/resume", { ...session, sessionId }).catch((error: unknown) => {
          // It has several errors for a session it cannot read. A new one works in every case.
          throw error instanceof RpcError ? new SessionLost() : error;
        });
      }
      const set = (configId: string, value: string) =>
        peer.call("session/set_config_option", { sessionId, configId, value });
      await set("model", options.model);
      if (options.effort) await set("thought_level", options.effort);
      return sessionId;
    };
    try {
      return new AgySession(await Promise.race([open(), absent]), peer, child, options, missing);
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
    missing: string[],
  ) {
    this.#missing = missing;
    this.id = id;
    this.#peer = peer;
    this.#child = child;
    this.#options = options;
    peer.onNotification = (method, params) => {
      if (method !== "session/update") return;
      const { sessionUpdate, ...value } = Updated.parse(params).update;
      const news = update(sessionUpdate, value);
      if (news) this.#turn?.reader.read(news);
    };
    peer.onRequest = async (method, params) => {
      const asked = request(method, params);
      switch (asked?.type) {
        case "session/request_permission":
          return this.#decide(asked.value);
        case "elicitation/create":
          return this.#question(asked.value.requestedSchema?.properties ?? {});
        case undefined:
          throw new Error(`Unsupported: ${method}`);
      }
    };
  }

  async run({ text, images }: Prompt, context: TurnContext): Promise<TurnOutcome> {
    const names = this.#options.mcpServers.map(({ name }) => name);
    const reader = new AgyReader(context, names);
    this.#turn = { context, reader };
    for (const name of this.#missing) context.notice(noServer(name));
    try {
      const params = {
        sessionId: this.id,
        prompt: [
          ...images.map(({ mediaType, data }) => ({ type: "image", mimeType: mediaType, data })),
          ...(text ? [{ type: "text", text }] : []),
        ],
      };
      const { stopReason, usage } = await this.#peer.call("session/prompt", params, Ended);
      return reader.end(stopReason, usage);
    } catch (error) {
      if (error instanceof RpcError) return { result: failureFrom(error.message), usage: null };
      return crashed("Antigravity");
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

  async #decide({ toolCall, options }: Permission): Promise<object> {
    const turn = this.#turn;
    if (!turn) return { outcome: { outcome: "cancelled" } };
    const call = turn.reader.callFrom(toolCall);
    let allowed: boolean | undefined = false;
    if (call.kind === "mcp" || this.#options.tools === "workspace")
      allowed = await turn.context.approve(call).catch(() => undefined);
    if (allowed === undefined) return { outcome: { outcome: "cancelled" } };
    if (!allowed) turn.reader.declined(toolCall.toolCallId);
    const wanted = allowed ? "allow_once" : "reject_once";
    const option = options.find(({ kind }) => kind === wanted);
    if (!option) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: option.optionId } };
  }

  /** Each question is a field of a form, with a second field for an answer of one's own. */
  async #question(fields: Record<string, Field>): Promise<object> {
    const asked = Object.entries(fields)
      .filter(([id]) => !id.endsWith("_other"))
      .map(([id, field]) => ({ id, field, choices: choicesOf(field) }));
    const questions = asked.map(({ id, field, choices }) => ({
      id,
      text: field.title ?? field.description ?? "",
      multiple: field.type === "array",
      options: choices.map(({ label }) => ({ label })),
    }));
    const answers = await this.#turn?.context.question(questions).catch(() => undefined);
    if (!answers) return { action: "cancel" };
    const content: Record<string, string | string[]> = {};
    for (const { id, field, choices } of asked) {
      const given = answers[id] ?? [];
      const values = choices.filter(({ label }) => given.includes(label)).map(({ value }) => value);
      const own = given.filter((text) => !choices.some(({ label }) => label === text));
      const [first] = values;
      if (first !== undefined) content[id] = field.type === "array" ? values : first;
      if (own.length > 0) content[choices.length > 0 ? `${id}_other` : id] = own.join(", ");
    }
    return { action: "accept", content };
  }
}

type Permission = Extract<Asked, { type: "session/request_permission" }>["value"];

const choicesOf = ({ oneOf, items }: Field) =>
  (oneOf ?? items?.anyOf ?? items?.oneOf ?? []).map(({ title, const: value }) => ({
    label: title ?? value,
    value,
  }));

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

  read({ type, value }: Update): void {
    switch (type) {
      case "agent_message_chunk":
        this.#text("message", value.content?.text);
        break;
      case "agent_thought_chunk":
        this.#text("reasoning", value.content?.text);
        break;
      case "tool_call":
      case "tool_call_update":
        this.#tool(value);
        break;
    }
  }

  declined(callId: string): void {
    this.#declined.add(callId);
  }

  end(stopReason: string, usage: Tokens | undefined): TurnOutcome {
    this.#close();
    if (stopReason === "cancelled") return { result: { status: "interrupted" }, usage: null };
    if (this.#error) return { result: failureFrom(this.#error), usage: null };
    if (stopReason !== "end_turn") return { result: tooLong("Antigravity"), usage: usageOf(usage) };
    return { result: { status: "completed" }, usage: usageOf(usage) };
  }

  /** MCP tools come under their own name, or as arguments of one tool that calls them. */
  callFrom({ name, rawInput = {} }: Told): ToolCall {
    const through = name === "call_mcp_tool" ? ThroughOne.safeParse(rawInput).data : undefined;
    if (through) {
      const { ServerName: server, ToolName, Arguments: input } = through;
      return { kind: "mcp", name: ToolName, server, input };
    }
    const input = Object.fromEntries(
      Object.entries(rawInput).filter(([key]) => !AGY_ARGUMENTS.has(key)),
    );
    const server = this.#servers
      .filter((one) => name.startsWith(`mcp_${one}_`))
      .sort((a, b) => b.length - a.length)[0];
    if (server) return { kind: "mcp", name: name.slice(`mcp_${server}_`.length), server, input };
    return { kind: kinds[name] ?? "other", name, input };
  }

  #tool(update: ToolUpdate): void {
    this.#close();
    const { toolCallId: id, status, rawOutput, content, rawInput } = update;
    let item = this.#tools.get(id);
    if (!item) {
      item = { type: "tool", id, ...this.callFrom(update) };
      // It looks up how to call an MCP tool in files that it wrote itself. Nobody asked for that.
      if (item.name === "read_file" && String(rawInput?.Path).includes(OWN_NOTES)) return;
      this.#tools.set(id, item);
      this.#context.start(item);
    }
    if (status !== "completed" && status !== "failed") return;
    const [told, exitCode] =
      typeof rawOutput === "object" ? [rawOutput.output, rawOutput.exit_code] : [rawOutput];
    const output = told ?? content?.[0]?.content?.text;
    const failed = status === "failed" || Boolean(exitCode);
    this.#context.complete(
      { ...item, ...(output && { output }) },
      this.#declined.has(id) ? "declined" : failed ? "failed" : "completed",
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

const kinds: Record<string, ToolCall["kind"]> = {
  run_command: "command",
  write_file: "edit",
  edit_file: "edit",
};

const usageOf = (usage: Tokens | undefined): Usage | null =>
  usage
    ? {
        inputTokens: usage.inputTokens + usage.cachedReadTokens,
        cachedInputTokens: usage.cachedReadTokens,
        outputTokens: usage.outputTokens,
      }
    : null;

type Described = { name: string; url: string; tools: Record<string, { eager: true }> };

/**
 * YAML that is also JSON, so that nothing in a name or address needs care. It must be exactly right:
 * with one unknown shape in it, agy ignores the whole file and offers all of its own tools.
 */
function agentFile(servers: Described[]): string {
  return `---
name: chat
description: Talks with a person and uses the connected servers.
tools: ["ask_question", "read_file"]
mcpServers: ${JSON.stringify(servers)}
---
You are a helpful assistant. You work through the tools of the connected MCP servers.
`;
}
