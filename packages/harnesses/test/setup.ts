import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  type Answer,
  type ConversationSettings,
  type Credential,
  defaultModels,
  Engine,
  type Harness,
  type HarnessEvent,
  type HarnessId,
  type HarnessSession,
  type Image,
  type LogEvent,
  type McpServer,
  memoryStore,
  type Request,
} from "@levanify/harness-core";
import { me } from "../../core/test/fake.ts";
import { localFolders, startGateway } from "../src/index.ts";
import { startMockMcp } from "./mock-mcp.ts";
import { startMockModel } from "./mock-model.ts";

export const KEY = "real-provider-key";
export const MCP_TOKEN = "real-mcp-token";

const modelOf: Record<HarnessId, string> = {
  claude: "claude-haiku-5-5",
  codex: "gpt-6-luna",
  antigravity: "gemini-4-hydrogen",
};

const credentials = (apiKey: string, url: string): Record<HarnessId, Credential> => ({
  claude: { type: "anthropic", apiKey, baseUrl: url },
  codex: { type: "openai", apiKey, baseUrl: `${url}/v1` },
  antigravity: { type: "gemini", apiKey, baseUrl: url },
});

/** An engine with real harness programs, a scripted model and an MCP server. */
export async function setup(harnesses: Harness[], trustedHosts: string[] = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "harness-")));
  const model = await startMockModel(KEY);
  const mcp = await startMockMcp(MCP_TOKEN);
  const gateway = await startGateway({ trustedHosts: [model.host, mcp.host, ...trustedHosts] });
  const store = memoryStore();
  let apiKey = KEY;
  const connected = new Map<string, McpServer[]>();
  const start = () =>
    new Engine({
      harnesses,
      store,
      gateway,
      tools: ["mcp", "workspace"],
      folders: localFolders(root),
      mcpServers: async ({ id }) => connected.get(id) ?? [],
      credential: async (harness) => credentials(apiKey, model.url)[harness],
    });
  let engine = start();
  const probe = { name: "probe", url: mcp.url, headers: { authorization: `Bearer ${MCP_TOKEN}` } };

  return {
    root,
    model,
    mcp,
    probe,
    store,
    get engine() {
      return engine;
    },
    useKey(key: string) {
      apiKey = key;
    },
    async conversation({
      mcpServers = [],
      ...settings
    }: Partial<ConversationSettings> & { mcpServers?: McpServer[] } = {}): Promise<string> {
      const { id } = await engine.createConversation(me, settings);
      connected.set(id, mcpServers);
      return id;
    },
    /** One session of a harness, without an engine around it. */
    async session(harness: Harness): Promise<HarnessSession> {
      const { access } = await gateway.grant(credentials(apiKey, model.url)[harness.id], []);
      const folders = await localFolders(root).open("alone", harness.id);
      const name = defaultModels.find((one) => one.harness === harness.id)?.id ?? "";
      return harness.start({
        ...{ ...folders, access, mcpServers: [], tools: "workspace", instructions: "" },
        model: name,
      });
    },
    /** As after a restart of the server: only the store and the files are left. */
    async restart() {
      await engine.close();
      engine = start();
    },
    /** Runs one turn to its end, answering requests, and returns its events. */
    async turn(
      conversationId: string,
      harness: HarnessId,
      text: string,
      on: {
        images?: Image[];
        request?(request: Request): Answer;
        event?(event: HarnessEvent): void | Promise<void>;
      } = {},
    ): Promise<HarnessEvent[]> {
      const before = (await store.readLog(conversationId, 0)).at(-1)?.seq ?? 0;
      const { turnId } = await engine.send(conversationId, {
        text,
        model: modelOf[harness],
        ...(on.images && { images: on.images }),
      });
      const events: HarnessEvent[] = [];
      for await (const event of engine.events(conversationId, before)) {
        if (event.turnId !== turnId) continue;
        events.push(event);
        await on.event?.(event);
        if (event.type === "request.opened" && on.request) {
          await engine.answer(conversationId, event.request.id, on.request(event.request));
        }
        if (event.type === "turn.ended") break;
      }
      return events;
    },
    async close() {
      await engine.close();
      await gateway.close();
      model.close();
      mcp.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** 64 by 64 pixels of one colour. The scripted model knows them by their data. */
export const pictures = {
  red: picture([255, 0, 0]),
  green: picture([0, 160, 0]),
  blue: picture([0, 0, 255]),
};

function picture(color: number[]): Image {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    const sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const row = Buffer.from([0, ...Array.from({ length: 64 }, () => color).flat()]);
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 64 }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return { mediaType: "image/png", data: png.toString("base64") };
}

export const ofType = <T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) =>
  events.filter((event): event is Extract<HarnessEvent, { type: T }> => event.type === type);

export const replyIn = (events: HarnessEvent[]) =>
  ofType(events, "item.completed")
    .flatMap(({ item }) =>
      item.type === "message" && item.role === "assistant" ? [item.text.trim()] : [],
    )
    .join("\n");

export const toolsIn = (events: HarnessEvent[]) =>
  ofType(events, "item.completed").flatMap(({ item, status }) =>
    item.type === "tool" ? [{ ...item, status }] : [],
  );

export const resultIn = (events: HarnessEvent[]) => {
  const last = events.at(-1) as LogEvent;
  return last.type === "turn.ended" ? last.result : undefined;
};
