import type { HarnessId, McpServer } from "@levanify/harness-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { antigravityHarness, claudeHarness, codexHarness } from "../src/index.ts";
import { resultIn, setup, toolsIn } from "./setup.ts";

/**
 * Real Office, Sites, Memory and Brain servers, reached by all three real harnesses. Give their
 * addresses and keys as JSON: {"office":{"url":"http://localhost:4100/mcp","key":"..."},"sites":...}
 */
type Sibling = "office" | "sites" | "memory" | "brain";
const servers: Partial<Record<Sibling, { url: string; key: string }>> = JSON.parse(
  process.env.HARNESS_TEST_SIBLINGS ?? "{}",
);
const mcpServers: McpServer[] = Object.entries(servers).map(([name, { url, key }]) => ({
  name,
  url,
  headers: { Authorization: `Bearer ${key}` },
  trusted: true,
}));

/** Written by one harness, then read by every one. `$` becomes a name used nowhere else. */
const cases = {
  office: ['create {"type":"document","title":"$","changeId":"g1-$"}', 'search {"query":"$"}'],
  sites: ['create_site {"name":"$"}', "list_sites {}"],
  memory: ['remember {"text":"The marker is $."}', 'recall {"query":"$"}'],
  brain: [
    'feed {"items":[{"key":"note:$","kind":"note","title":"$","text":"The marker is $."}]}',
    'search {"query":"$"}',
  ],
} as const;
const order: HarnessId[] = ["claude", "codex", "antigravity"];

describe.skipIf(mcpServers.length === 0)("the sibling SDKs", () => {
  let world: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    const hosts = mcpServers.map(({ url }) => new URL(url).host);
    world = await setup([claudeHarness(), codexHarness(), antigravityHarness()], hosts);
  });
  afterAll(() => world.close());

  const all = Object.keys(servers) as (keyof typeof cases)[];
  it.each(all.flatMap((server) => order.map((writer) => ({ server, writer }))))(
    "$server: what $writer makes, every harness finds",
    async ({ server, writer }) => {
      const name = `Beacon${Math.random().toString(36).slice(2, 10)}`;
      const [write, read] = cases[server].map((call) => call.replaceAll("$", name));
      const conversation = await world.conversation({ mcpServers });
      const use = async (harness: HarnessId, call = "") => {
        const events = await world.turn(conversation, harness, `mcp ${server}/${call}`);
        expect(resultIn(events)).toEqual({ status: "completed" });
        const [tool] = toolsIn(events);
        expect(tool, tool?.output).toMatchObject({ kind: "mcp", server, status: "completed" });
        return tool?.output ?? "";
      };
      await use(writer, write);
      for (const reader of order) expect(await use(reader, read)).toContain(name);
    },
  );
});
