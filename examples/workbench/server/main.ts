/**
 * One app on all five SDKs. Starts its own Office, Sites, Memory and Brain, runs the harness server
 * inside, and serves the page. Everything listens on this machine only and is kept in `.data`.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { createHarnessClient } from "@levanify/harness-client";
import { Message } from "@levanify/harness-core";
import { createHarnessServer } from "@levanify/harness-server";
import react from "@vitejs/plugin-react";
import { createServer as createVite } from "vite";
import { listBrain, openInBrain, startBrain } from "./brain.ts";
import { people, tokenFor } from "./host.ts";
import { listFacts, memoryOf, startMemory } from "./memory.ts";
import { startOffice } from "./office.ts";
import { stopAll } from "./processes.ts";
import { address, home, kept, ports, root, secret } from "./settings.ts";
import { listSites, startSites } from "./sites.ts";

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopAll();
    process.exit(0);
  });
}
process.once("exit", stopAll);

console.log("Starting Office, Sites, Memory and Brain. The first time takes a minute.");
await Promise.all([startOffice(), startSites(), startMemory(), startBrain()]);

const harness = await createHarnessServer({
  people,
  origin: address("app"),
  masterKey: await kept("harness-master-key", secret),
  dataDir: join(home, "harness"),
  login: true,
});

const client = createHarnessClient({ baseUrl: address("app"), token: () => tokenFor("app") });
/** Messages pass through here, so that Memory can add what it knows and hear what was said. */
async function send(id: string, given: unknown) {
  const message = Message.parse(given);
  const chat = memoryOf(id);
  const context = [await chat.context(message.text), message.context].filter(Boolean).join("\n\n");
  const { turnId } = await client.send(id, {
    ...message,
    ...(context && { context }),
  });
  void remember(id, turnId, message.text).catch((error) => console.error("Memory:", error));
  return { turnId };
}

async function remember(id: string, turnId: string, user: string): Promise<void> {
  const said: string[] = [];
  for await (const event of client.events(id)) {
    if (event.turnId !== turnId) continue;
    if (event.type === "item.completed") {
      const { item } = event;
      if (item.type === "message" && item.role === "assistant") said.push(item.text);
      // What the company knows stays in Brain alone. From a copy in Memory, the model would go on
      // telling the old price after a colleague has changed it, without looking.
      if (item.type === "tool" && item.server === "brain") return;
    }
    if (event.type === "turn.ended") break;
  }
  if (user.trim() && said.length > 0)
    await memoryOf(id).save({ user, assistant: said.join("\n\n"), turn: turnId });
}

/** What is in Sites, Memory and Brain, whenever it changes. Office tells the page itself. */
async function tellChanges(response: ServerResponse): Promise<void> {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let last = "";
  while (!response.closed) {
    const [sites, facts, brain] = await Promise.all([listSites(), listFacts(), listBrain()]);
    const now = JSON.stringify({ sites, facts, ...brain });
    if (now !== last) response.write(`data: ${now}\n\n`);
    last = now;
    await sleep(2_000);
  }
}

/** What the page asks of this app itself. */
async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { pathname } = new URL(request.url ?? "/", address("app"));
  const [, , what, id = "", part] = pathname.split("/").map(decodeURIComponent);
  const say = (body: unknown) =>
    response.setHeader("content-type", "application/json").end(JSON.stringify(body));
  switch (`${request.method} ${what}${part ? `/${part}` : ""}`) {
    // Where your app would look at who is signed in.
    case "POST office-token":
      response.end(await tokenFor("office"));
      return;
    case "POST harness-token":
      response.end(await tokenFor("app"));
      return;
    case "POST conversations/messages":
      say(await send(id, await json(request)));
      return;
    case "GET brain":
      say(await openInBrain(id));
      return;
    case "GET changes":
      return tellChanges(response);
    default:
      response.writeHead(404).end();
  }
}

const inside = await harness.listen(0);
const vite = await createVite({
  configFile: false,
  root: join(root, "web"),
  plugins: [react()],
  resolve: { dedupe: ["react", "react-dom"] },
  server: {
    middlewareMode: true,
    fs: { allow: [join(root, "../..")] },
    hmr: { port: 5187 },
    proxy: { "/v1": `http://127.0.0.1:${inside.port}` },
  },
});
const server = http.createServer((request, response) => {
  if (!request.url?.startsWith("/api/")) return vite.middlewares(request, response);
  answer(request, response).catch((error: Error) => {
    if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: error.message } }));
  });
});
await new Promise<void>((done) => server.listen(ports.app, "127.0.0.1", done));

console.log(`\nOpen ${address("app")}\nStop with Ctrl+C.`);
