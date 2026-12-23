import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Answer,
  type ConversationSettings,
  type Credential,
  Engine,
  type Harness,
  type HarnessEvent,
  type HarnessId,
  type LogEvent,
  type McpServer,
  memoryStore,
  type Request,
} from "@levanify/harness-core";
import { localFolders, startGateway } from "../src/index.ts";
import { startMockMcp } from "./mock-mcp.ts";
import { startMockModel } from "./mock-model.ts";

export const KEY = "real-provider-key";
export const MCP_TOKEN = "real-mcp-token";

export const modelOf: Record<HarnessId, string> = {
  claude: "claude-haiku-5-5",
  codex: "gpt-6-luna",
  antigravity: "gemini-4-hydrogen",
};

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
      credential: async (harness): Promise<Credential> =>
        harness === "claude"
          ? { type: "anthropic", apiKey, baseUrl: model.url }
          : harness === "codex"
            ? { type: "openai", apiKey, baseUrl: `${model.url}/v1` }
            : { type: "gemini", apiKey, baseUrl: model.url },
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
      const { id } = await engine.createConversation("test", settings);
      connected.set(id, mcpServers);
      return id;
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
      on: { request?(request: Request): Answer; event?(event: HarnessEvent): void } = {},
    ): Promise<HarnessEvent[]> {
      const before = (await store.readLog(conversationId, 0)).at(-1)?.seq ?? 0;
      const { turnId } = await engine.send(conversationId, { text, model: modelOf[harness] });
      const events: HarnessEvent[] = [];
      for await (const event of engine.events(conversationId, before)) {
        if (event.turnId !== turnId) continue;
        events.push(event);
        on.event?.(event);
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
