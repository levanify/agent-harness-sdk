import http from "node:http";
import { inflateSync } from "node:zlib";

// biome-ignore lint/suspicious/noExplicitAny: three providers' request bodies.
type Json = any;

type Entry = { from: "user" | "tool" | "other"; text: string };
type Reply =
  | { say: string; delayMs?: number }
  | { server: string; mcp: string; input: Json }
  | { shell: string }
  /** Gemini only. */
  | { read: string }
  | { ask: { question: string; options: string[] } };

/**
 * Speaks the Anthropic, OpenAI and Gemini streaming protocols, so that the real harnesses can run
 * without an account. It does what the last line of the user's message says:
 * `say hello`, `mcp add {"a":1}`, `mcp office/search {}`, `shell pwd`, `ask`, `slow`, `look` for the colours of its images, or `recall` to list every
 * `marker-…` word it was sent.
 */
export async function startMockModel(key: string) {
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
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: string | undefined, data: Json) => {
      if (!response.destroyed) {
        response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
      }
    };
    await provider.write(replyTo(provider.read(body), text), send, body);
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

const command = /^(say|mcp|shell|read|ask|slow|recall|look)\b ?(.*)$/;

function replyTo(entries: Entry[], raw: string): Reply {
  const at = entries.findLastIndex(
    ({ from, text }) => from === "user" && command.test(text.trimEnd().split("\n").at(-1) ?? ""),
  );
  const [, verb, rest = ""] =
    command.exec(entries[at]?.text.trimEnd().split("\n").at(-1) ?? "") ?? [];
  const results = entries.slice(at + 1).filter(({ from }) => from === "tool");
  if (results.length > 0) return { say: `result: ${results.map(({ text }) => text).join(" ")}` };
  switch (verb) {
    case "mcp": {
      const [name = "", ...input] = rest.split(" ");
      const [tool = "", server = "probe"] = name.split("/").reverse();
      return { server, mcp: tool, input: JSON.parse(input.join(" ")) };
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
    const usage = { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 1 };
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
    const block = isText
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `toolu_${id()}`, name: tool?.name, input: {} };
    send("content_block_start", { type: "content_block_start", index: 0, content_block: block });
    const deltas = isText
      ? words(reply.say).map((text) => ({ type: "text_delta", text }))
      : [{ type: "input_json_delta", partial_json: JSON.stringify(tool?.input) }];
    for (const delta of deltas) {
      send("content_block_delta", { type: "content_block_delta", index: 0, delta });
      await pause(isText ? (reply.delayMs ?? 5) : 0);
    }
    send("content_block_stop", { type: "content_block_stop", index: 0 });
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
    const at = { output_index: 0 };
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
      item = {
        type: "custom_tool_call",
        id: `ctc_${id()}`,
        call_id: `call_${id()}`,
        name: "exec",
        namespace: "functions",
        status: "completed",
        input: `text(JSON.stringify(await tools.${call}))`,
      };
      emit("response.output_item.added", {
        ...at,
        item: { ...item, status: "in_progress", input: "" },
      });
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
      response: { ...response, status: "completed", output: [item], usage },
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
            : "read" in reply
              ? { name: "read_file", args: { Path: reply.read } }
              : {
                  name: "ask_question",
                  args: { questions: [{ ...reply.ask, is_multi_select: false }] },
                };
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

const unwrap = (text: string) =>
  /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text)?.[1] ?? text;

const providers = [anthropic, openai, gemini];
