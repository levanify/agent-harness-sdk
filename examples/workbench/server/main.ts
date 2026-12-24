/**
 * One app on all five SDKs. Starts its own Office, Sites, Memory and Brain, runs the harness server
 * inside, and serves the page. Everything listens on this machine only and is kept in `.data`.
 */
import http from "node:http";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createHarnessClient } from "@levanify/harness-client";
import { createHarnessServer } from "@levanify/harness-server";
import react from "@vitejs/plugin-react";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { createServer as createVite } from "vite";
import { z } from "zod";
import { listBrain, openInBrain, startBrain } from "./brain.ts";
import { listFacts, memoryOf, startMemory } from "./memory.ts";
import { officeToken, startOffice } from "./office.ts";
import { stopAll } from "./processes.ts";
import { address, home, kept, me, ports, root, secret } from "./settings.ts";
import { listSites, startSites } from "./sites.ts";

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopAll();
    process.exit(0);
  });
}
process.once("exit", stopAll);

console.log("Starting Office, Sites, Memory and Brain. The first time takes a minute.");
const [office, sites, memory, brain] = await Promise.all([
  startOffice(),
  startSites(),
  startMemory(),
  startBrain(),
]);
const services = { office, sites, memory, brain };

const serverKey = await kept("harness-server-key", secret);
const harness = await createHarnessServer({
  serverKey,
  masterKey: await kept("harness-master-key", secret),
  dataDir: join(home, "harness"),
  login: true,
  trustedHosts: Object.values(services).map(({ url }) => new URL(url).host),
});

const app = new Hono();
app.onError((error, c) => c.json({ error: { message: error.message } }, 502));

app.post("/api/office-token", async (c) => c.text(await officeToken()));

app.post("/api/harness-token", async () =>
  harness.app.request("/v1/tokens", {
    method: "POST",
    headers: { authorization: `Bearer ${serverKey}` },
    body: JSON.stringify({ user: me.id }),
  }),
);

const Outgoing = z.object({ text: z.string(), context: z.string().optional() }).loose();
/** Messages pass through here, so that Memory can add what it knows and hear what was said. */
app.post("/api/conversations/:id/messages", async (c) => {
  const id = c.req.param("id");
  const message = Outgoing.parse(await c.req.json());
  const chat = memoryOf(id);
  const context = [await chat.context(message.text), message.context].filter(Boolean).join("\n\n");
  const { turnId } = await client.send(id, {
    ...(message as unknown as Parameters<typeof client.send>[1]),
    ...(context && { context }),
  });
  void remember(id, turnId, message.text).catch((error) => console.error("Memory:", error));
  return c.json({ turnId });
});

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

app.get("/api/brain/:id", async (c) => c.json(await openInBrain(c.req.param("id"))));

/** What is in Sites, Memory and Brain, whenever it changes. Office tells the page itself. */
app.get("/api/changes", (c) =>
  streamSSE(c, async (stream) => {
    let last = "";
    while (!stream.aborted) {
      const [sites, facts, brain] = await Promise.all([listSites(), listFacts(), listBrain()]);
      const now = JSON.stringify({ sites, facts, ...brain });
      if (now !== last) await stream.writeSSE({ data: now });
      last = now;
      await stream.sleep(2_000);
    }
  }),
);
app.route("/", harness.app);

const vite = await createVite({
  configFile: false,
  root: join(root, "web"),
  plugins: [react()],
  resolve: { dedupe: ["react", "react-dom"] },
  server: { middlewareMode: true, fs: { allow: [join(root, "../..")] }, hmr: { port: 5187 } },
});
const answer = getRequestListener(app.fetch);
const server = http.createServer((request, response) => {
  if (/^\/(api|v1)\//.test(request.url ?? "")) return void answer(request, response);
  vite.middlewares(request, response);
});
await new Promise<void>((done) => server.listen(ports.app, "127.0.0.1", done));

const client = createHarnessClient({ baseUrl: address("app"), token: serverKey, user: me.id });
for (const [name, { url, key }] of Object.entries(services)) {
  // Each of them has its own permissions and its own undo, so nobody is asked twice.
  await client.putConnection(name, {
    url,
    headers: { Authorization: `Bearer ${key}` },
    trusted: true,
  });
}
console.log(`\nOpen ${address("app")}\nStop with Ctrl+C.`);
