import type { Conversation, ServerAddress, ToolCall } from "./contracts.ts";

/**
 * What "allow for this conversation" covers: one MCP tool, one exact command, or file edits. Undefined
 * for a command that nobody has named: that can only be allowed once.
 */
export function scopeOf(call: ToolCall, servers: readonly ServerAddress[]): string | undefined {
  switch (call.kind) {
    case "mcp": {
      // With its address: later, another server may have the same name.
      const server = servers.find(({ name }) => name === call.server);
      return `mcp:${JSON.stringify([call.server, server?.url, call.name, ...(server?.capabilities ? [server.capabilities] : [])])}`;
    }
    case "command":
      return call.input === undefined ? undefined : `command:${JSON.stringify(call.input)}`;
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
  servers: readonly ServerAddress[],
): boolean {
  if (conversation.approval === "auto") return true;
  if (call.kind === "mcp") {
    const server = servers.find((candidate) => candidate.name === call.server);
    if (server?.trusted) return true;
  }
  const scope = scopeOf(call, servers);
  return scope !== undefined && conversation.allowed.includes(scope);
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
