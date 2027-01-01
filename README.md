# Agent Harness SDK

**Claude, GPT and Gemini in one conversation on your server, each in its own lab's harness.**

Pick a Claude model and the turn runs in the Claude Agent SDK. Switch to GPT and Codex carries on. Switch to Gemini and Antigravity does. Your app sees one conversation, one stream of events and one way to ask for approval. Your documents, sites and memory stay the same, because every harness reaches the same MCP servers.

![A conversation that went from Codex to Antigravity and back to Claude, which still knows what was decided](docs/images/chat.jpg)

There is no home-made agent loop in here. The labs tune their harnesses to their own models, so this runs the real programs and translates between them.

Read [what is tested and what is not](#what-is-tested-and-what-is-not) before you rely on it.

## Start

You need Node 26 and pnpm.

```bash
pnpm install && pnpm install-antigravity
```

```bash
cp .env.example .env
```

Put a secret in `.env`; the file says how to make it. Then start the server, and the example chat in a second terminal:

```bash
pnpm start
```

```bash
pnpm chat
```

Open [localhost:4710](http://localhost:4710), sign in with the owner key that the server printed, choose **Keys and connections**, and add an Anthropic, OpenAI, Gemini or Amazon Bedrock key.

If you are the only user, `HARNESS_LOGIN=true` in `.env` uses the logins of Claude Code, Codex and Antigravity (`agy`) that this machine already has. It works only while the server listens on this machine alone. The labs do not allow those logins behind a product for others.

## Put it in your app

Your app has users already. Give Harness the page where they sign in (`HOST_APP_URL`) and a secret that both know (`HOST_APP_SECRET`), and your backend says who is there:

```ts
import { signHostPerson } from "@agent-access/client";

app.get("/api/harness-token", async (c) => {
  const { id, name } = c.get("user");
  const organizations = [{ id: "acme", name: "Acme" }]; // or none
  return c.text(
    await signHostPerson(secret, "https://harness.example.com", { id, name, organizations }),
  );
});
```

The browser talks to the server with it. Name your app's address in `HARNESS_ORIGINS`:

```tsx
import { createHarnessClient } from "@levanify/harness-client";
import { useConversation } from "@levanify/harness-client/react";

const client = createHarnessClient({
  baseUrl: "https://harness.example.com",
  token: () => fetch("/api/harness-token").then((response) => response.text()),
});
const { id } = await client.createConversation({ instructions: "You help with travel plans." });

function Chat() {
  const { view, running, send, answer, interrupt } = useConversation(client, id);
  // view.turns: what was said, the tools used, and what is waiting for the user
}

await client.send(id, { model: "claude-opus-5-6", text: "Plan three days in Kyoto." });
await client.send(id, { model: "gemini-4-hydrogen", text: "Make it cheaper." }); // Antigravity takes over
```

Messages can have images: `images: [await imageFrom(file)]`. The next model sees them too, when the user switches.

`context` is for the model only: what the user has selected in your app, or what a memory service found. It stays apart from the user's words, in the stream and in what the next model is told.

The stream picks up where it was after a lost connection or a reload. The [example chat](examples/chat/src) is a complete client in about 700 lines.

To run it inside your own Node server, use `createHarnessServer` from `@levanify/harness-server`, or `Engine` from `@levanify/harness-core` with your own storage. It keeps its data in `dataDir`, or in the `database` that you give it: `await openDatabase({ url: "postgres://..." })` from the same package. That one is yours to close. The packages are not on npm yet. Each [release](https://github.com/levanify/agent-harness-sdk/releases) has them as files. They need each other, so tell pnpm where all of them are:

```json
{
  "dependencies": {
    "@agent-access/client": "file:files/agent-access-client-0.5.1.tgz",
    "@levanify/harness-server": "file:files/levanify-harness-server-0.6.0.tgz",
    "@levanify/harness-client": "file:files/levanify-harness-client-0.6.0.tgz"
  },
  "pnpm": {
    "overrides": {
      "@agent-access/client": "file:files/agent-access-client-0.5.1.tgz",
      "@agent-kit/database": "file:files/agent-kit-database-0.2.0.tgz",
      "@agent-kit/product": "file:files/agent-kit-product-0.2.1.tgz",
      "@levanify/harness-core": "file:files/levanify-harness-core-0.6.0.tgz",
      "@levanify/harness-adapters": "file:files/levanify-harness-adapters-0.6.0.tgz"
    }
  }
}
```

Each package has a second entry for programs on [Effect](https://effect.website) 4, such as `@levanify/harness-client/effect`. There a failure is a value with a type, events are a `Stream`, and closing the scope ends whatever was started in it:

```ts
import { Harness } from "@levanify/harness-client/effect";
import { Effect, Stream } from "effect";

const talk = Effect.gen(function* () {
  const harness = yield* Harness;
  const { id } = yield* harness.createConversation();
  yield* harness.send(id, { model: "claude-opus-5-6", text: "Plan three days in Kyoto." });
  yield* harness.events(id).pipe(
    Stream.takeUntil((event) => event.type === "turn.ended"),
    Stream.runForEach((event) => Effect.log(event.type)),
  );
}).pipe(Effect.provide(Harness.layer({ baseUrl, token })));
```

## People, organizations and credits

With [Agent Access](https://github.com/levanify/agent-access-sdk), people sign in there, once for all its products. [Set up Agent Access](#set-up-agent-access) has the steps.

- A conversation belongs to one person, and works for one of their organizations or only for them. Nobody else can open it. When they leave the organization, it closes.
- Agents and scripts can read and write conversations for whoever connected them. They cannot touch keys or connections, or delete a conversation. One that may write can also answer approvals, with **Allow in this conversation** too, and can set a conversation to `approval: "auto"`, after which nobody is asked.
- `HARNESS_PRICES` charges the organization's credits for the use of your shared keys. A user's own key costs none.

## Set up Agent Access

[Agent Access](https://github.com/levanify/agent-access-sdk) is a small server of its own. It keeps the accounts, groups and invitations for every Agent Kit product, so people sign in once for all of them. You need it when several people use one server. Alone, an owner key is enough. When Harness is part of your own app, [use your app’s sign-in](#put-it-in-your-app) in place of it.

**1. Start Agent Access**

```sh
git clone https://github.com/levanify/agent-access-sdk.git
cd agent-access-sdk
pnpm install
pnpm dev
```

It prints its address, http://localhost:8788, and an owner key. Sign in with the key, and give your name and email address. You now run this server.

**2. Connect Agent Harness**

In Agent Access open **Projects**, and fill in **Connect a project**:

| Field                    | On your own computer                    | On a server                                   |
| ------------------------ | --------------------------------------- | --------------------------------------------- |
| Name                     | Agent Harness                           | Agent Harness                                 |
| Address                  | `http://localhost:4710`                 | `https://harness.example.com`                 |
| Sign-in address          | `http://localhost:4710/access/callback` | `https://harness.example.com/access/callback` |
| MCP address              | `http://localhost:4710/v1`              | `https://harness.example.com/v1`              |
| Agents may be allowed to | `read`, `write`                         | the same                                      |

`localhost:4710` is the example chat, which passes these addresses on to the server. The last address ends in `/v1`, because Harness gives agents an HTTP API and no MCP server.

Press **Connect**. It shows three settings, and the secret only this once.

**3. Give Agent Harness the three settings**

Put them in `.env`, with the values you got. Then start the server, and `pnpm chat` in a second terminal:

```sh
AGENT_ACCESS_URL=http://localhost:8788
AGENT_ACCESS_ID=project_…
AGENT_ACCESS_SECRET=secret_…
```

```sh
pnpm start
```

Open http://localhost:4710 and sign in. You go to Agent Access, and come back signed in.

**4. Bring people in**

In Agent Access, make an organization and invite people to it by email address. A conversation is never shared. It belongs to one person, and works for one of their organizations or only for them.

**5. Connect an agent**

Agents and scripts use the address with `/v1`, and a key. Make one in Agent Access, under **Your agents**. The admins of the organization see there what they did: names such as `start_thread` and `send_turn`, and ids, never what was written.

**Good to know**

- Set only one of `AGENT_ACCESS_…`, `HOST_APP_…` and `OWNER_KEY`. With two of them the server does not start.
- Decide before you begin to work. With another one of the three, people get other IDs, and cannot open what they made before.
- Outside your own computer both servers need an `https://` address. Set `ORIGIN` to the one of Harness. [Run Agent Access](https://github.com/levanify/agent-access-sdk/blob/main/docs/self-hosting.md) has its settings, with sign-in by Google or a company account.
- Whoever is removed in Agent Access loses access here within about a minute.

## Whiteboards, tables, sites and the others

Products that use the same Agent Access need no keys. `client.products(location.href)` lists them, each with a `page` where the person allows it for one organization. Conversations for that organization can then work in it, as that person and never with more than was allowed. They ask before each tool, as with any other server.

Any other MCP server is connected once, with a key, and all three harnesses use it with the same tools and the same data:

```ts
await client.putConnection("tickets", {
  url: "https://tickets.example.com/mcp",
  headers: { Authorization: `Bearer ${key}` },
});
```

The [workbench](examples/workbench) is one app on all of them, with what the models make next to the chat:

![The workbench: Gemini made slides whose numbers are linked to a spreadsheet that Claude made](docs/images/workbench.jpg)

Servers on a private network must be named in `HARNESS_TRUSTED_HOSTS`, for example `localhost:4100`. `trusted: true` runs a server's tools without asking. When you take that back, or change its headers, it counts from the next turn. `connections` on a conversation limits it to some of them.

## Shell and files

By default a harness gets your MCP servers and may ask the user questions. It has no shell and no file tools.

With a sandbox, conversations can also be created with `tools: "workspace"`. Every running conversation then gets its own container, with no network at all, a read-only system and only its own folder. Build the image once, then set `HARNESS_SANDBOX=docker`:

```bash
pnpm build-sandbox
```

Another sandbox (E2B, Modal, AgentCore and so on) fits if it can run the image and keep stdin and stdout open. That is [one function](packages/harnesses/src/sandbox/sandboxed.ts).

## Run it for others

The server keeps conversations, images and stored keys in Postgres. For one person or a small team nothing has to be set up: Postgres is then built into the server, in `HARNESS_DATA_DIR`. To use a server of your own, name an empty database:

```sh
DATABASE_URL=postgres://user:password@host/harness
```

| Setting                                                                               |                                                                                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                        | A Postgres server. The login has to own its database, and needs no other rights |
| `DATABASE_POOL`                                                                       | Most connections to it. 5 if not set                                            |
| `SQLITE_FILE`                                                                         | Fills a new, empty database from the `harness.db` of v0.4.1 or older            |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Where images go. Without a bucket they are in the database                      |

The [Dockerfile](Dockerfile) makes an image of the server with the three harness programs. Build it yourself and do not publish it, because Claude Code's licence does not allow that:

```sh
docker build --tag agent-harness .
docker run --publish 4700:4700 --volume harness:/data --env-file .env agent-harness
```

Set `ORIGIN` and who comes in: inside a container there is no owner key made for you. `GET /healthz` answers when it is ready.

- **Run one copy on a database.** Turns that are under way are in its memory, and a copy that starts ends the turns that another one left open, in the log only: the other one goes on with them. So in an update stop the old one before you start the new one, also with a Postgres server, and use no rolling update. Give it 30 seconds to stop.
- `/data` has the built-in database, unless `DATABASE_URL` is set, and the folders in which harnesses work. When those folders are lost, conversations go on: the harness is told the conversation again. Files that a harness made in its workspace are gone.
- Without a bucket, saving an image in the built-in database takes much memory for a moment. For many people use a Postgres server.
- The image cannot start containers, so `HARNESS_SANDBOX=docker` does not work in it. Conversations there have the tools of products and connections, and no shell.

The built-in database is for one process at a time. A second server on the same folder refuses to start.

**A backup** of the built-in database is a copy of `HARNESS_DATA_DIR` while the server is stopped. For a server, use `pg_dump`. Keep `HARNESS_MASTER_KEY` too: without it nobody can read the stored keys.

## How it works

```
 browser ──HTTP, SSE──▶ server ──▶ engine ──▶ Claude Agent SDK ─┐
                          │          │   ├───▶ Codex app-server ─┼──▶ gateway ──▶ model providers
                      Postgres   log of the ─▶ Antigravity ─────┘    adds the    MCP servers
                                conversation                          real keys
```

- **The log is the conversation.** Each harness keeps its own session as a cache of it. When a harness takes over, it is told what it has not seen: everything the first time, only the difference when it comes back. The `handoff` event says how much was carried, shortened or left out.
- **One policy.** Harnesses ask about every tool call and the engine decides: trusted, already allowed, or a question to the user.
- **Harnesses never hold a key.** They call a gateway on the same machine with a throwaway address, and it adds the real key on the way out.

[docs/design.md](docs/design.md) has the reasons, the limits and the security model. [docs/research](docs/research) has what we found out about each harness.

## What is tested and what is not

|                                                                      |                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real Claude, Codex and Antigravity programs against a scripted model | 29 shared cases each: streaming, exact token counts, images, tools, file changes, approvals and refusals of each kind, questions, failed tools, slow and missing servers, a broken connection, rate limits, stopping at every point, closing in a turn, resume, lost session, killed process, wrong key, no secrets left on disk. Three more for what only Codex does |
| The same cases inside Docker                                         | Yes, plus tests of the isolation and of switching between all three. CI runs them for every change                                                                                                                                                                                                                                                                    |
| Real Office, Sites, Memory and Brain servers                         | Each harness wrote something in each, and all three found it. With real models: Claude and Gemini worked on the same files, site, memory and notes in the workbench. Since the four take their people from the workbench, only a short try with Claude, one call to each, and Office with a Postgres outside Docker                                                   |
| **Real models**                                                      | **Claude and Gemini**, with logins: conversations, images, and switching between the two. Codex reached OpenAI but its plan had no quota left. Gemini with an API key uses another Google program, which has only met the scripted model. The adapter for the Gemini login (`agy`) was rewritten after its last real run, so try it first                             |
| Agent Access                                                         | A real one, in a browser: signing in, allowing Whiteboard for an organization, and the real Claude program with a scripted model drawing on a board, credits held and settled, and a person removed, who was out within a minute                                                                                                                                      |
| Amazon Bedrock                                                       | The requests look right against a stand-in. No call to AWS was made. Claude models only                                                                                                                                                                                                                                                                               |
| The server, its API and the client                                   | Every endpoint as every kind of caller, every method of the client, the program with its settings, and the example chat in a real browser. [catalogue.json](catalogue.json) names the tests of each                                                                                                                                                                   |
| Load, several servers                                                | No. One copy of the server                                                                                                                                                                                                                                                                                                                                            |
| Windows                                                              | No. macOS on Apple silicon, and Linux in Docker                                                                                                                                                                                                                                                                                                                       |

So before you ship, try one real turn with tools on each key you plan to offer. `HARNESS_TEST_LIVE=claude-haiku-5-5,gemini-4-hydrogen pnpm vitest run live` does a small one on this machine's login. On a Mac, add `HARNESS_TEST_KEYCHAIN=1`: the programs may then ask for your keychain.

## Before you offer this to others

This is what we read on 24 December 2026, not legal advice.

- **Anthropic**: a product for others must use API keys or a cloud provider, not claude.ai logins. Its terms say users bring their own key and that you may not resell usage, so ask Anthropic in writing before you host this with your own key. Do not call your product Claude Code.
- **OpenAI**: use API keys. ChatGPT logins are for the person who owns them. Codex calls the interface we use experimental.
- **Google**: a login may serve only the person who owns it, through Google's own unchanged program. That is what login mode does. With keys, we drive the program inside Google's Apache-2.0 Python package directly. Google does not promise that its protocol stays the same, so the version is pinned.
- Claude Code is not open source. Build the sandbox image yourself and do not publish it.

## Develop

`pnpm check` runs the standard of Agent Kit, lint, types and tests. `pnpm test:sandbox` builds the image and runs the real programs in Docker. On a Mac that is the only place where they run by default, because they may ask for your keychain. [AGENTS.md](AGENTS.md) has the rules of the code, and [docs/extending.md](docs/extending.md) says how to add a harness, a key, a setting or a database.

Apache-2.0. Not affiliated with Anthropic, OpenAI or Google.
