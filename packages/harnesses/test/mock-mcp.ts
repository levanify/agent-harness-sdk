import http from "node:http";

/**
 * A remote MCP server that wants a bearer token. Its tool `add` fails when `a` < 0. `wait` takes
 * longer than anyone waits, and answers once the server is told to go on.
 */
export async function startMockMcp(token: string) {
  /** More tools to list. Calling one answers with its arguments. */
  const extra: { name: string; description: string; inputSchema: object }[] = [];
  let goOn = () => {};
  let delayMs = 0;
  const calls: { name: string; authorization: string | undefined }[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { authorization } = request.headers;
    if (authorization !== `Bearer ${token}`) return void response.writeHead(401).end();
    if (request.method !== "POST") return void response.writeHead(405).end();
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) return void response.writeHead(202).end();
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    let result: object = {};
    if (method === "initialize") {
      const { protocolVersion } = params;
      result = {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "probe", version: "1" },
      };
    } else if (method === "tools/list") {
      const number = { type: "number" };
      const inputSchema = {
        type: "object",
        properties: { a: number, b: number },
        required: ["a", "b"],
      };
      const add = { name: "add", description: "Adds two numbers", inputSchema };
      const wait = { name: "wait", description: "Waits", inputSchema: { type: "object" } };
      result = { tools: [add, wait, ...extra] };
    } else if (method === "tools/call") {
      calls.push({ name: params.name, authorization });
      if (params.name === "wait") {
        await new Promise<void>((resolve) => {
          goOn = resolve;
        });
      }
      const { a, b } = params.arguments ?? {};
      const text = params.name === "add" ? `sum=${a + b}` : JSON.stringify(params.arguments);
      result =
        a < 0
          ? { content: [{ type: "text", text: "a is too small" }], isError: true }
          : { content: [{ type: "text", text }] };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return {
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    extra,
    goOn: () => goOn(),
    /** From now on, every answer takes this long. */
    slowDown(ms: number) {
      delayMs = ms;
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
