import type { ApprovalRequest, Conversation, McpServer } from "./contracts.ts";

/** What "allow for this conversation" covers: one MCP tool, one exact command, or file edits. */
export function scopeOf(request: ApprovalRequest): string {
  switch (request.kind) {
    case "mcp":
      return `mcp:${request.server}:${request.name}`;
    case "command":
      return `command:${JSON.stringify(request.input)}`;
    case "edit":
      return "edit";
    case "other":
      return `other:${request.name}`;
  }
}

/** The one place that decides whether a person is asked. Harnesses ask about everything. */
export function isAllowed(
  request: ApprovalRequest,
  conversation: Conversation,
  servers: readonly McpServer[],
): boolean {
  if (conversation.approval === "auto") return true;
  if (request.kind === "mcp") {
    const server = servers.find((candidate) => candidate.name === request.server);
    if (server?.trusted) return true;
  }
  return conversation.allowed.includes(scopeOf(request));
}
