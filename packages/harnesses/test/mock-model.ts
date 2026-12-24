import http from "node:http";
import { inflateSync } from "node:zlib";

// biome-ignore lint/suspicious/noExplicitAny: three providers' request bodies.
type Json = any;

type Entry = { from: "user" | "tool" | "other"; text: string };
type Refusal = { refuse: number };
type Reply =
  | { say: string; delayMs?: number; think?: string; cut?: true }
  /** Codex only. Starts a sub-agent with this message. */
  | { spawn: string }
  /** Codex only. Runs this in the JavaScript that it gives the model. */
  | { script: string }
  | { write: { path: string; content: string } }
  | { server: string; mcp: string; input: Json }
  | { shell: string }
  /** Gemini only. */
  | { read: string }
  | { ask: { question: string; options: string[] } };

/**
 * Speaks the Anthropic, OpenAI and Gemini streaming protocols, so that the real harnesses can run
 * without an account. It does what the last line of the user's message says:
 * `say hello`, `think hello` to do so before the reply, `mcp add {"a":1}`, `mcp office/search {}`,
 * `shell pwd`, `write /path content`, `ask`, `slow`, `look` for the colours of its images, `refuse
 * 429` to answer with that status, `cut hello` to break the connection halfway the first time, or `recall` to list every `marker-…` word it was sent.
 */
export async function startMockModel(key: string) {
  const broken = new Set<string>();
  const seen: { url: string; key: string; body: Json }[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body: Json = text.startsWith("{") ? JSON.parse(text) : {};
    const url = request.url ?? "";
    const {
      authorization = "",
      "x-api-key": anthropic,
      "x-goog-api-key": gemini,
    } = request.headers;
    const given = String(anthropic ?? gemini ?? authorization.replace("Bearer ", ""));
    seen.push({ url, key: given, body });
    if (given !== key) {
      response.writeHead(401, { "content-type": "application/json" });
      const error = {
        type: "authentication_error",
        message: "API key not valid",
        status: "UNAUTHENTICATED",
      };
      response.end(JSON.stringify({ type: "error", error: { ...error, code: 401 } }));
      return;
    }
    const provider = providers.find(({ matches }) => matches.test(url));
    if (!provider) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 10, data: [], models: [] }));
      return;
    }
    const reply = replyTo(provider.read(body), text);
    if ("refuse" in reply) {
      response.writeHead(reply.refuse, { "content-type": "application/json" });
      const error = { type: "rate_limit_error", message: "No.", status: "RESOURCE_EXHAUSTED" };
      response.end(JSON.stringify({ type: "error", error: { ...error, code: reply.refuse } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    // Breaks the connection in the middle, the first time.
    let left = "say" in reply && reply.cut && !broken.has(reply.say) ? 8 : Infinity;
    if ("say" in reply && reply.cut) broken.add(reply.say);
    const send = (event: string | undefined, data: Json) => {
      if (left-- === 0) setImmediate(() => response.destroy());
      if (!response.destroyed && left >= 0) {
        response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
      }
    };
    await provider.write(reply, send, body);
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return {
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const command =
  /^(say|think|mcp|shell|write|read|ask|slow|recall|look|refuse|cut|spawn|script)\b ?(.*)$/;

function replyTo(entries: Entry[], raw: string): Reply | Refusal {
  const at = entries.findLastIndex(
    ({ from, text }) => from === "user" && command.test(text.trimEnd().split("\n").at(-1) ?? ""),
  );
  const [, verb, rest = ""] =
    command.exec(entries[at]?.text.trimEnd().split("\n").at(-1) ?? "") ?? [];
  const results = entries.slice(at + 1).filter(({ from }) => from === "tool");
  // Longer than the sub-agent takes.
  if (results.length > 0 && verb === "spawn") return { say: "the final answer", delayMs: 1_000 };
  if (results.length > 0) return { say: `result: ${results.map(({ text }) => text).join(" ")}` };
  switch (verb) {
    case "mcp": {
      const [name = "", ...input] = rest.split(" ");
      const [tool = "", server = "probe"] = name.split("/").reverse();
      return { server, mcp: tool, input: JSON.parse(input.join(" ")) };
    }
    case "cut":
      return { say: rest, cut: true };
    case "spawn":
      return { spawn: rest };
    case "script":
      return { script: rest };
    case "think":
      return { think: `Let me think. ${rest}`, say: rest };
    // An HTTP status instead of an answer.
    case "refuse":
      return { refuse: Number(rest) };
    case "write": {
      const [path = "", ...content] = rest.split(" ");
      return { write: { path, content: content.join(" ") } };
    }
    case "shell":
      return { shell: rest };
    case "read":
      return { read: rest };
    case "ask":
      return { ask: { question: "Which color?", options: ["Red", "Blue"] } };
    case "look": {
      const seen = [...raw.matchAll(/iVBORw0KGgo[\w+/=]+/g)].map(([data]) => data);
      return { say: `I see ${seen.map((data) => colorOf(data)).join(" ") || "nothing"}` };
    }
    case "slow":
      return { say: "one two three four five six seven eight nine ten ".repeat(5), delayMs: 200 };
    case "recall":
      return { say: `I know ${[...new Set(raw.match(/marker-\w+/g))].join(" ") || "nothing"}` };
    default:
      return { say: rest || "ok" };
  }
}

/** The first pixel of an RGB picture. */
function colorOf(data: string): string {
  const png = Buffer.from(data, "base64");
  const start = png.indexOf("IDAT") + 4;
  const [, red = 0, green = 0, blue = 0] = inflateSync(png.subarray(start));
  return red > green && red > blue ? "red" : green > blue ? "green" : "blue";
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const words = (text: string) => text.match(/\S+\s*/g) ?? [];
const id = () => crypto.randomUUID().slice(0, 8);

const flatten = (content: Json): string =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .map((part: Json) => part.text ?? flatten(part.content ?? part.output ?? ""))
        .join("\n");

type Provider = {
  matches: RegExp;
  read(body: Json): Entry[];
  write(
    reply: Reply,
    send: (event: string | undefined, data: Json) => void,
    body: Json,
  ): Promise<void>;
};

const anthropic: Provider = {
  matches: /\/v1\/messages(\?|$)/,
  read: ({ messages }) =>
    messages.flatMap(({ role, content }: Json) =>
      typeof content === "string"
        ? [{ from: role === "user" ? "user" : "other", text: content }]
        : content.map((part: Json) => ({
            from: part.type === "tool_result" ? "tool" : role === "user" ? "user" : "other",
            text: part.text ?? flatten(part.content ?? ""),
          })),
    ),
  async write(reply, send, body) {
    // Without the cached ones, unlike the other two.
    const usage = { input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 1 };
    const message = {
      id: `msg_${id()}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [],
    };
    send("message_start", {
      type: "message_start",
      message: { ...message, stop_reason: null, usage },
    });
    const isText = "say" in reply;
    const tool =
      "mcp" in reply
        ? { name: `mcp__${reply.server}__${reply.mcp}`, input: reply.input }
        : "shell" in reply
          ? { name: "Bash", input: { command: reply.shell, description: "Run it" } }
          : "write" in reply
            ? {
                name: "Write",
                input: { file_path: reply.write.path, content: reply.write.content },
              }
            : "ask" in reply
              ? {
                  name: "AskUserQuestion",
                  input: {
                    questions: [
                      {
                        question: reply.ask.question,
                        header: "Color",
                        multiSelect: false,
                        options: reply.ask.options.map((label) => ({ label, description: label })),
                      },
                    ],
                  },
                }
              : undefined;
    const think = "say" in reply && reply.think;
    if (think) {
      const at = { index: 0 };
      const content_block = { type: "thinking", thinking: "", signature: "" };
      send("content_block_start", { type: "content_block_start", ...at, content_block });
      for (const thinking of words(think))
        send("content_block_delta", {
          type: "content_block_delta",
          ...at,
          delta: { type: "thinking_delta", thinking },
        });
      const signed = { type: "signature_delta", signature: "c2ln" };
      send("content_block_delta", { type: "content_block_delta", ...at, delta: signed });
      send("content_block_stop", { type: "content_block_stop", ...at });
    }
    const index = think ? 1 : 0;
    const block = isText
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `toolu_${id()}`, name: tool?.name, input: {} };
    send("content_block_start", { type: "content_block_start", index, content_block: block });
    const deltas = isText
      ? words(reply.say).map((text) => ({ type: "text_delta", text }))
      : [{ type: "input_json_delta", partial_json: JSON.stringify(tool?.input) }];
    for (const delta of deltas) {
      send("content_block_delta", { type: "content_block_delta", index, delta });
      await pause(isText ? (reply.delayMs ?? 5) : 0);
    }
    send("content_block_stop", { type: "content_block_stop", index });
    const stop_reason = isText ? "end_turn" : "tool_use";
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason },
      usage: { ...usage, output_tokens: 20 },
    });
    send("message_stop", { type: "message_stop" });
  },
};

const openai: Provider = {
  matches: /\/responses(\?|$)/,
  read: ({ input }) =>
    input.map((item: Json) => ({
      from: /output$/.test(item.type) ? "tool" : item.role === "user" ? "user" : "other",
      text: flatten(item.content ?? item.output ?? ""),
    })),
  async write(reply, send, body) {
    let sequence_number = 0;
    const emit = (type: string, data: Json) =>
      send(type, { type, sequence_number: sequence_number++, ...data });
    const response = {
      id: `resp_${id()}`,
      object: "response",
      model: body.model,
      output: [] as Json[],
    };
    emit("response.created", { response: { ...response, status: "in_progress" } });
    const think = "say" in reply && reply.think;
    const output: Json[] = [];
    if (think) {
      const thought = { type: "reasoning", id: `rs_${id()}`, summary: [] as Json[] };
      const inside = { output_index: 0, item_id: thought.id, summary_index: 0 };
      emit("response.output_item.added", { output_index: 0, item: thought });
      emit("response.reasoning_summary_part.added", {
        ...inside,
        part: { type: "summary_text", text: "" },
      });
      for (const delta of words(think))
        emit("response.reasoning_summary_text.delta", { ...inside, delta });
      emit("response.reasoning_summary_text.done", { ...inside, text: think });
      const item = { ...thought, summary: [{ type: "summary_text", text: think }] };
      emit("response.output_item.done", { output_index: 0, item });
      output.push(item);
    }
    const at = { output_index: output.length };
    let item: Json;
    if ("say" in reply) {
      item = {
        type: "message",
        id: `msg_${id()}`,
        role: "assistant",
        status: "in_progress",
        content: [],
      };
      const inside = { ...at, item_id: item.id, content_index: 0 };
      emit("response.output_item.added", { ...at, item });
      emit("response.content_part.added", {
        ...inside,
        part: { type: "output_text", text: "", annotations: [] },
      });
      for (const delta of words(reply.say)) {
        emit("response.output_text.delta", { ...inside, delta });
        await pause(reply.delayMs ?? 5);
      }
      const content = [{ type: "output_text", text: reply.say, annotations: [] }];
      item = { ...item, status: "completed", content };
    } else {
      // Current models reach their tools through JavaScript.
      const call =
        "mcp" in reply
          ? `mcp__${reply.server}__${reply.mcp}(${JSON.stringify(reply.input)})`
          : "shell" in reply
            ? `exec_command(${JSON.stringify({ cmd: reply.shell })})`
            : "write" in reply
              ? `apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${reply.write.path}\n+${reply.write.content}\n*** End Patch`)})`
              : "script" in reply
                ? reply.script
                : `message_user__request_user_input(${JSON.stringify({
                    questions: [
                      {
                        id: "color",
                        header: "Color",
                        question: "ask" in reply ? reply.ask.question : "",
                        options: ("ask" in reply ? reply.ask.options : []).map((label) => ({
                          label,
                          description: label,
                        })),
                      },
                    ],
                  })})`;
      const ids = { id: `ctc_${id()}`, call_id: `call_${id()}`, status: "completed" };
      if ("spawn" in reply) {
        const task = { task_name: "helper", message: reply.spawn, fork_turns: "none" };
        const called = { namespace: "collaboration", name: "spawn_agent" };
        item = { ...ids, ...called, type: "function_call", arguments: JSON.stringify(task) };
      } else {
        const input = `text(JSON.stringify(await tools.${call}))`;
        const called = { namespace: "functions", name: "exec" };
        item = { ...ids, ...called, type: "custom_tool_call", input };
        const begun = { ...item, status: "in_progress", input: "" };
        emit("response.output_item.added", { ...at, item: begun });
      }
    }
    emit("response.output_item.done", { ...at, item });
    const usage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 120,
    };
    emit("response.completed", {
      response: { ...response, status: "completed", output: [...output, item], usage },
    });
  },
};

const gemini: Provider = {
  matches: /:(streamGenerateContent|generateContent)/,
  read: ({ contents = [] }) =>
    contents.flatMap(({ role, parts }: Json) =>
      parts.map((part: Json) =>
        part.functionResponse
          ? { from: "tool", text: JSON.stringify(part.functionResponse.response) }
          : // The harness wraps what the user typed in a tag of its own.
            { from: role === "user" ? "user" : "other", text: unwrap(part.text ?? "") },
      ),
    ),
  async write(reply, send, body) {
    const usageMetadata = {
      promptTokenCount: 100,
      cachedContentTokenCount: 40,
      candidatesTokenCount: 20,
      totalTokenCount: 120,
    };
    const parts = (content: Json[], extra: Json = {}) =>
      send(undefined, {
        candidates: [{ content: { role: "model", parts: content }, index: 0, ...extra }],
        usageMetadata,
      });
    if ("say" in reply) {
      for (const text of words(reply.think ?? "")) parts([{ text, thought: true }]);
      for (const text of words(reply.say)) {
        parts([{ text }]);
        await pause(reply.delayMs ?? 5);
      }
    } else {
      const offered: Json[] = (body.tools ?? []).flatMap((one: Json) => one.functionDeclarations);
      const direct = "mcp" in reply ? `mcp_${reply.server}_${reply.mcp}` : "";
      const call: { name: string; args: Json } =
        "mcp" in reply
          ? offered.some(({ name }) => name === direct)
            ? { name: direct, args: reply.input }
            : {
                name: "call_mcp_tool",
                args: { ServerName: reply.server, ToolName: reply.mcp, Arguments: reply.input },
              }
          : "shell" in reply
            ? { name: "run_command", args: { CommandLine: reply.shell, WaitMsBeforeAsync: 5000 } }
            : "write" in reply
              ? writing(offered, reply.write)
              : "read" in reply
                ? { name: "read_file", args: { Path: reply.read } }
                : "ask" in reply
                  ? {
                      name: "ask_question",
                      args: { questions: [{ ...reply.ask, is_multi_select: false }] },
                    }
                  : { name: "codex_only", args: {} };
      // Antigravity adds these to the arguments of some tools, and refuses them on the others.
      const tool = offered.find(({ name }) => name === call.name);
      const known = (tool?.parametersJsonSchema ?? tool?.parameters)?.properties ?? {};
      const about = Object.fromEntries(
        ["toolSummary", "toolAction"].filter((key) => key in known).map((key) => [key, "Test"]),
      );
      const functionCall = { name: call.name, args: { ...call.args, ...about } };
      parts([{ functionCall: { id: `call_${id()}`, ...functionCall }, thoughtSignature: "c2ln" }]);
    }
    parts([{ text: "" }], { finishReason: "STOP" });
  },
};

/** The two programs of Google name this tool and its arguments differently. */
const writing = (offered: Json[], { path, content }: { path: string; content: string }) =>
  offered.some(({ name }) => name === "write_file")
    ? { name: "write_file", args: { Path: path, Content: content, Overwrite: false } }
    : {
        name: "write_to_file",
        args: { TargetFile: path, CodeContent: content, Overwrite: false, Description: "Test" },
      };

const unwrap = (text: string) =>
  /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text)?.[1] ?? text;

const providers = [anthropic, openai, gemini];
