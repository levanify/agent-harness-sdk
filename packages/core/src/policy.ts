import type { Conversation, McpServer, ToolCall } from "./contracts.ts";

/** What "allow for this conversation" covers: one MCP tool, one exact command, or file edits. */
export function scopeOf(call: ToolCall, servers: readonly McpServer[]): string {
  switch (call.kind) {
    case "mcp": {
      // With its address: later, another server may have the same name.
      const url = servers.find(({ name }) => name === call.server)?.url;
      return `mcp:${JSON.stringify([call.server, url, call.name])}`;
    }
    case "command":
      return `command:${JSON.stringify(call.input)}`;
    case "edit":
      return "edit";
    case "other":
      return `other:${call.name}`;
  }
}

/** The one place that decides whether a person is asked. Harnesses ask about everything. */
export function isAllowed(
  call: ToolCall,
  conversation: Conversation,
  servers: readonly McpServer[],
): boolean {
  if (conversation.approval === "auto") return true;
  if (call.kind === "mcp") {
    const server = servers.find((candidate) => candidate.name === call.server);
    if (server?.trusted) return true;
  }
  return conversation.allowed.includes(scopeOf(call, servers));
}

/** What a person reads when they are asked. */
export function titleOf(call: ToolCall): string {
  switch (call.kind) {
    case "mcp":
      return `Use ${call.name} from ${call.server}`;
    case "command":
      return "Run a command";
    case "edit":
      return "Change files";
    case "other":
      return `Use ${call.name}`;
  }
}
