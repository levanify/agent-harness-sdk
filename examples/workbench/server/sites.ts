import { readFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { start } from "./processes.ts";
import { address, home, kept, me, ports, root } from "./settings.ts";

export type Site = { slug: string; name: string; version: number; live: boolean; changed: string };

const origin = address("sites");
let agentKey = "";
let consoleCookie = "";

export async function startSites() {
  const data = join(home, "sites");
  const main = join(root, "node_modules/agent-sites-sdk/targets/node/dist/main.js");
  const env = { PORT: String(ports.sites), DATA_DIR: data };
  await start("sites", process.execPath, [main], env, origin);
  const ownerKey = JSON.parse(await readFile(join(data, "keys.json"), "utf8")).OWNER_KEY;
  const form = (path: string, fields: Record<string, string>, scopes: string[] = []) => {
    const body = new URLSearchParams(fields);
    for (const scope of scopes) body.append("scope", scope);
    return fetch(origin + path, {
      method: "POST",
      redirect: "manual",
      headers: { origin, cookie: consoleCookie },
      body,
    });
  };
  const signedIn = await form("/signin", {
    key: ownerKey,
    name: me.name,
    email: me.email,
    return: "/",
  });
  consoleCookie = cookiesOf(signedIn.headers.getSetCookie());
  if (!consoleCookie) throw new Error(`Sites did not sign in: ${signedIn.status}`);
  agentKey = await kept("sites-agent-key", async () => {
    // Without "publish": the assistant makes drafts, and you put them online.
    const fields = { do: "create-key", name: "Workbench", where: "all" };
    const page = await (await form("/connect", fields, ["read", "write"])).text();
    const key = page.match(/ask_[\w-]+/)?.[0];
    if (!key) throw new Error("Sites did not make a key.");
    return key;
  });
  await startPreview();
  return { url: `${origin}/mcp`, key: agentKey };
}

/** Sites has no list over plain HTTP, so this is the call an agent would make. */
export async function listSites(): Promise<Site[]> {
  const answer = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agentKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_sites", arguments: {} },
    }),
  });
  const { result } = await answer.json();
  type Listed = {
    slug: string;
    name: string;
    draft_version: number | null;
    live_version: number | null;
    last_change: { at: string } | null;
  };
  return result.structuredContent.sites.map((site: Listed) => ({
    slug: site.slug,
    name: site.name,
    version: site.draft_version ?? 0,
    live: site.live_version !== null,
    changed: site.last_change?.at ?? "",
  }));
}

const cookiesOf = (lines: string[]) => lines.map((line) => line.split(";")[0]).join("; ");

/**
 * Shows drafts inside the workbench. Sites lets nobody frame a draft, and signs its editors in with
 * a cookie that a frame does not get. So this signs in on the server and passes the pages on.
 */
async function startPreview(): Promise<void> {
  const sessions = new Map<string, Promise<string>>();
  const session = (slug: string) => {
    const known = sessions.get(slug) ?? signIn(slug);
    sessions.set(slug, known);
    known.catch(() => sessions.delete(slug));
    return known;
  };
  const server = http.createServer(async (request, response) => {
    const slug = request.headers.host?.match(/^([a-z0-9-]+)\.localhost:/)?.[1];
    if (!slug) return void response.writeHead(404).end();
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const pass = async () => {
        const headers: http.OutgoingHttpHeaders = {
          ...request.headers,
          cookie: await session(slug),
          "accept-encoding": "identity",
        };
        delete headers["sec-fetch-site"];
        if (headers.origin) headers.origin = `http://${draftHost(slug)}`;
        const { method = "GET", url = "/" } = request;
        return ask(draftHost(slug), url, { method, headers }, Buffer.concat(chunks));
      };
      let answer = await pass();
      if (answer.status === 401 || answer.headers.location?.startsWith(`${origin}/open/`)) {
        sessions.delete(slug);
        answer = await pass();
      }
      const headers = { ...answer.headers };
      delete headers["set-cookie"];
      headers["content-security-policy"] = headers["content-security-policy"]
        ?.toString()
        .replace("frame-ancestors 'self'", `frame-ancestors ${address("app")}`);
      if (!headers["content-security-policy"]) delete headers["content-security-policy"];
      response.writeHead(answer.status, headers).end(answer.body);
    } catch (error) {
      response.writeHead(502, { "content-type": "text/plain" }).end((error as Error).message);
    }
  });
  await new Promise<void>((done) => server.listen(ports.preview, "127.0.0.1", done));
}

const draftHost = (slug: string) => `${slug}--draft.localhost:${ports.sites}`;

/** The way a browser signs in to a draft: from the draft to the console and back with a code. */
async function signIn(slug: string): Promise<string> {
  let cookie = "";
  let next = new URL(`http://${draftHost(slug)}/`);
  for (let step = 0; step < 6; step++) {
    const console = next.host === new URL(origin).host;
    const answer = await ask(next.host, next.pathname + next.search, {
      headers: { cookie: console ? consoleCookie : cookie },
    });
    if (!console) {
      const added = cookiesOf(answer.headers["set-cookie"] ?? []);
      cookie = [cookie, added].filter(Boolean).join("; ");
    }
    if (answer.status < 300 || answer.status >= 400) break;
    next = new URL(answer.headers.location ?? "/", next);
    if (next.pathname === "/") return cookie;
  }
  throw new Error("This draft cannot be opened.");
}

function ask(host: string, path: string, options: http.RequestOptions, body?: Buffer) {
  type Reply = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };
  return new Promise<Reply>((done, fail) => {
    const headers = { ...options.headers, host };
    const request = http.request(
      { ...options, headers, hostname: "127.0.0.1", port: ports.sites, path },
      async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk);
        const { statusCode: status = 502 } = response;
        done({ status, headers: response.headers, body: Buffer.concat(chunks) });
      },
    );
    request.on("error", fail);
    request.end(body);
  });
}
