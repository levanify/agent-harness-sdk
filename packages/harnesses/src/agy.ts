/** Antigravity through its command line program. */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { newId } from "@agent-kit/product/effect";
import {
  type Harness,
  type HarnessSession,
  SessionLost,
  type SessionOptions,
  type TurnContext,
} from "@levanify/harness-core/effect";
import { Effect, Result, Schema } from "effect";
import {
  type Asked,
  Ended,
  type Field,
  request,
  Started,
  update,
  updated,
} from "./agy-protocol.ts";
import { AgyReader } from "./agy-reader.ts";
import { ProgramEnded } from "./errors.ts";
import { failureFrom, toolsOf } from "./google.ts";
import { broken, notStarted, startProgram } from "./programs.ts";
import { peerOf } from "./rpc.ts";
import { baseEnv, loginEnv } from "./settings.ts";
import { client, crashed, noServer } from "./words.ts";

const write = (file: string, text: string) =>
  Effect.tryPromise({
    try: () => mkdir(dirname(file), { recursive: true }).then(() => writeFile(file, text)),
    catch: broken,
  });

/** Its settings, its agent, and which servers do not answer. */
const prepare = Effect.fnUntraced(function* (options: SessionOptions, folder: string) {
  const settings = options.access.type === "api" ? { modelProvider: "gemini" } : {};
  yield* write(join(folder, "antigravity-cli", "settings.json"), JSON.stringify(settings));
  // Every tool is marked to be offered as a tool of its own. Otherwise the model has one tool to call all others with,
  // whose arguments nothing describes, and Gemini then leaves out large ones.
  const missing: string[] = [];
  const described = yield* Effect.forEach(
    options.mcpServers,
    ({ name, url }) =>
      Effect.map(toolsOf(url), (names) => {
        if (!names) missing.push(name);
        const eager = (names ?? []).map((one) => [one, { eager: true as const }]);
        return { name, url, tools: Object.fromEntries(eager) };
      }),
    { concurrency: "unbounded" },
  );
  yield* write(join(folder, "config", "agents", "chat.md"), agentFile(described));
  return missing;
});

const start = Effect.fnUntraced(function* (options: SessionOptions, command: string) {
  const { access, home, instructions, mcpServers, resume, tools, workspace } = options;
  // Its own folder, so that the user's skills, servers and history stay out. The login is in the system's keychain and
  // still works.
  const folder = join(home, "agy");
  const missing = yield* prepare(options, folder);
  const env =
    access.type === "login"
      ? yield* loginEnv
      : {
          ...(yield* baseEnv(home)),
          ...{ GEMINI_API_KEY: "gateway", GOOGLE_GEMINI_BASE_URL: access.baseUrl },
        };
  // Rules in its settings do not keep it from its shell; an agent with a list of tools does. It must have `read_file`
  // for what it writes down itself. The rest needs permission, refused below.
  const args = ["acp", `--gemini-dir=${folder}`, ...(tools === "mcp" ? ["--agent", "chat"] : [])];
  const program = yield* startProgram({ command, args, cwd: workspace, env });
  const peer = yield* peerOf(program);

  const open = Effect.gen(function* () {
    yield* peer.call(
      "initialize",
      {
        ...{ protocolVersion: 1, clientInfo: client },
        clientCapabilities: { elicitation: { form: {} } },
      },
      Schema.Unknown,
    );
    const session = {
      cwd: workspace,
      mcpServers: mcpServers.map(({ name, url }) => ({ type: "http", headers: [], name, url })),
      ...(instructions && { _meta: { antigravity: { systemPrompt: { append: instructions } } } }),
    };
    if (resume)
      yield* peer.call("session/resume", { ...session, sessionId: resume }, Schema.Unknown).pipe(
        // It has several errors for a session it cannot read. A new one works in every case.
        Effect.catchTag("ProgramRefused", () => new SessionLost()),
      );
    const sessionId = resume ?? (yield* peer.call("session/new", session, Started)).sessionId;
    const set = (configId: string, value: string) =>
      peer.call("session/set_config_option", { sessionId, configId, value }, Schema.Unknown);
    yield* set("model", options.model);
    if (options.effort) yield* set("thought_level", options.effort);
    return sessionId;
  });
  const absent = Effect.mapError(
    program.absent,
    () =>
      new ProgramEnded({
        message: "Antigravity's `agy` is not installed. Install it and sign in once.",
      }),
  );
  const id = yield* Effect.raceFirst(open, absent);

  let turn: { context: TurnContext; reader: AgyReader } | undefined;
  peer.onNotification = (method, params) =>
    method === "session/update"
      ? Result.gen(function* () {
          const { sessionUpdate, ...value } = (yield* updated(params)).update;
          const news = yield* update(sessionUpdate, value);
          if (news) turn?.reader.read(news);
        })
      : Result.void;

  const cancelled = { outcome: { outcome: "cancelled" } };
  const decide = Effect.fnUntraced(function* ({ toolCall, options: choices }: Permission) {
    if (!turn) return cancelled;
    const { context, reader } = turn;
    const call = reader.callFrom(toolCall);
    const allowed =
      call.kind === "mcp" || tools === "workspace"
        ? yield* Effect.catchTag(context.approve(call), "TurnStopped", () => Effect.undefined)
        : false;
    if (allowed === undefined) return cancelled;
    if (!allowed) reader.declined(toolCall.toolCallId);
    const wanted = allowed ? "allow_once" : "reject_once";
    const option = choices.find(({ kind }) => kind === wanted);
    return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
  });
  /** Each question is a field of a form, with a second field for an answer of one's own. */
  const ask = Effect.fnUntraced(function* (fields: Record<string, Field>) {
    const asked = Object.entries(fields)
      .filter(([id]) => !id.endsWith("_other"))
      .map(([id, field]) => ({ id, field, choices: choicesOf(field) }));
    const questions = asked.map(({ id, field, choices }) => ({
      id,
      text: field.title ?? field.description ?? "",
      multiple: field.type === "array",
      options: choices.map(({ label }) => ({ label })),
    }));
    const answers =
      turn &&
      (yield* Effect.catchTag(
        turn.context.question(questions),
        "TurnStopped",
        () => Effect.undefined,
      ));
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
  });
  peer.onRequest = (method, params) =>
    Effect.gen(function* () {
      const asked = yield* Effect.fromResult(request(method, params));
      switch (asked?.type) {
        case "session/request_permission":
          return yield* decide(asked.value);
        case "elicitation/create":
          return yield* ask(asked.value.requestedSchema?.properties ?? {});
        case undefined:
          return yield* Effect.fail({ message: `Unsupported: ${method}` });
      }
    });

  const names = mcpServers.map(({ name }) => name);
  return {
    id,
    run: ({ text, images }, context) =>
      Effect.gen(function* () {
        const reader = new AgyReader(context, names, yield* newId);
        turn = { context, reader };
        // It does not try again until it is started again.
        for (const name of missing) context.notice(noServer(name));
        const prompt = [
          ...images.map(({ mediaType, data }) => ({ type: "image", mimeType: mediaType, data })),
          ...(text ? [{ type: "text", text }] : []),
        ];
        const params = { sessionId: id, prompt };
        const { stopReason, usage } = yield* peer.call("session/prompt", params, Ended);
        return reader.end(stopReason, usage);
      }).pipe(
        Effect.catchTags({
          ProgramRefused: ({ message }) =>
            Effect.succeed({ result: failureFrom(message), usage: null }),
          ProgramEnded: () => Effect.succeed(crashed("Antigravity")),
          Unexpected: () => Effect.succeed(crashed("Antigravity")),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            turn = undefined;
          }),
        ),
      ),
    interrupt: Effect.sync(() => peer.notify("session/cancel", { sessionId: id })),
  } satisfies HarnessSession;
});

/**
 * Antigravity through `agy acp`. It is the only way to use a Google login: the program that `antigravity.ts` drives
 * takes only keys. One person's login may serve that person alone, and only through Google's own unchanged program,
 * which is what this runs.
 */
export const makeAgy = (command = "agy"): Harness => ({
  id: "antigravity",
  accepts: ["gemini", "login"],
  start: (options) => Effect.mapError(start(options, command), notStarted),
});

type Permission = Extract<Asked, { type: "session/request_permission" }>["value"];

const choicesOf = ({ oneOf, items }: Field) =>
  (oneOf ?? items?.anyOf ?? items?.oneOf ?? []).map(({ title, const: value }) => ({
    label: title ?? value,
    value,
  }));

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
