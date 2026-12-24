# Agent Harness SDK

**Claude, GPT and Gemini in one conversation on your server, each in its own lab's harness.**

Pick a Claude model and the turn runs in the Claude Agent SDK. Switch to GPT and Codex carries on. Switch to Gemini and Antigravity does. Your app sees one conversation, one stream of events and one way to ask for approval. Your documents, sites and memory stay the same, because every harness reaches the same MCP servers.

![A conversation that went from Codex to Antigravity and back to Claude, which still knows what was decided](docs/images/chat.jpg)

There is no home-made agent loop in here. The labs tune their harnesses to their own models, so this runs the real programs and translates between them.

Version 0.1. Read [what is tested and what is not](#what-is-tested-and-what-is-not) before you rely on it.

## Start

You need Node 22.18 or later and pnpm.

```bash
pnpm install && pnpm install-antigravity
```

```bash
cp .env.example .env
```

Put two secrets in `.env`; the file says how to make them. Then start the server, and the example chat in a second terminal:

```bash
pnpm start
```

```bash
pnpm chat
```

Open [localhost:4710](http://localhost:4710), choose **Keys and connections**, and add an Anthropic, OpenAI, Gemini or Amazon Bedrock key.

If you are the only user, `HARNESS_LOGIN=true` in `.env` uses the logins of Claude Code, Codex and Antigravity (`agy`) that this machine already has. It works only while the server listens on this machine alone. The labs do not allow those logins behind a product for others.

## Put it in your app

Your backend holds the server key and hands each signed-in user a token:

```ts
const response = await fetch("http://127.0.0.1:4700/v1/tokens", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.HARNESS_SERVER_KEY}` },
  body: JSON.stringify({ user: session.userId }),
});
const { token } = await response.json();
```

The browser talks to the server with it:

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

To run it inside your own Node server, use `createHarnessServer` from `@levanify/harness-server`, or `Engine` from `@levanify/harness-core` with your own storage. The packages are not on npm yet. `pnpm build` and `pnpm pack` in each package make files you can install.

## Office, Sites, Memory and Brain

Connect a server once and all three harnesses use it, with the same tools and the same data:

```ts
await client.putConnection("office", {
  url: "http://localhost:4100/mcp",
  headers: { Authorization: `Bearer ${officeKey}` },
});
```

|                                                                  | Address when it runs on this machine | Key                       |
| ---------------------------------------------------------------- | ------------------------------------ | ------------------------- |
| [Agent Office SDK](https://github.com/levanify/agent-office-sdk) | `http://localhost:4100/mcp`          | Settings, Agents and apps |
| [Agent Sites SDK](https://github.com/levanify/agent-sites-sdk)   | `http://localhost:8787/mcp`          | Agents page               |
| [Agent Memory SDK](https://github.com/levanify/agent-memory-sdk) | `http://127.0.0.1:7490/mcp`          | Its owner key             |
| [Agent Brain SDK](https://github.com/levanify/agent-brain-sdk)   | `http://127.0.0.1:4747/mcp`          | A member's key            |

The [workbench](examples/workbench) is one app on all of them, with what the models make next to the chat:

![The workbench: Gemini made slides whose numbers are linked to a spreadsheet that Claude made](docs/images/workbench.jpg)

Servers on a private network must be named in `HARNESS_TRUSTED_HOSTS`, for example `localhost:4100`. Any other remote MCP server works the same way. `trusted: true` runs a server's tools without asking. `connections` on a conversation limits it to some of them.

## Shell and files

By default a harness gets your MCP servers and may ask the user questions. It has no shell and no file tools.

With a sandbox, conversations can also be created with `tools: "workspace"`. Every running conversation then gets its own container, with no network at all, a read-only system and only its own folder. Build the image once, then set `HARNESS_SANDBOX=docker`:

```bash
pnpm build-sandbox
```

Another sandbox (E2B, Modal, AgentCore and so on) fits if it can run the image and keep stdin and stdout open. That is [one function](packages/harnesses/src/sandbox/sandboxed.ts).

## How it works

```
 browser ──HTTP, SSE──▶ server ──▶ engine ──▶ Claude Agent SDK ─┐
                          │          │   ├───▶ Codex app-server ─┼──▶ gateway ──▶ model providers
                       SQLite    log of the ─▶ Antigravity ─────┘    adds the    MCP servers
                                conversation                          real keys
```

- **The log is the conversation.** Each harness keeps its own session as a cache of it. When a harness takes over, it is told what it has not seen: everything the first time, only the difference when it comes back. The `handoff` event says how much was carried, shortened or left out.
- **One policy.** Harnesses ask about every tool call and the engine decides: trusted, already allowed, or a question to the user.
- **Harnesses never hold a key.** They call a gateway on the same machine with a throwaway address, and it adds the real key on the way out.

[docs/design.md](docs/design.md) has the reasons, the limits and the security model. [docs/research](docs/research) has what we found out about each harness.

## What is tested and what is not

|                                                                      |                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real Claude, Codex and Antigravity programs against a scripted model | 25 shared cases each: streaming, exact token counts, images, tools, file changes, approvals, questions, failed tools, slow and missing servers, a broken connection, rate limits, stopping at every point, resume, lost session, killed process, wrong key, no secrets left on disk. Two more for what only Codex does                    |
| The same cases inside Docker                                         | Yes, plus tests of the isolation and of switching between all three. The last full run of these cases was here                                                                                                                                                                                                                            |
| Real Office, Sites, Memory and Brain servers                         | Each harness wrote something in each, and all three found it. With real models: Claude and Gemini worked on the same files, site, memory and notes in the workbench. Not repeated since the adapters were last changed                                                                                                                    |
| **Real models**                                                      | **Claude and Gemini**, with logins: conversations, images, and switching between the two. Codex reached OpenAI but its plan had no quota left. Gemini with an API key uses another Google program, which has only met the scripted model. The adapter for the Gemini login (`agy`) was rewritten after its last real run, so try it first |
| Amazon Bedrock                                                       | The requests look right against a stand-in. No call to AWS was made. Claude models only                                                                                                                                                                                                                                                   |
| Load, several servers                                                | No. One server with SQLite                                                                                                                                                                                                                                                                                                                |
| Windows                                                              | No. macOS on Apple silicon, and Linux in Docker                                                                                                                                                                                                                                                                                           |

So before you ship, try one real turn with tools on each key you plan to offer. `HARNESS_TEST_LIVE=claude-haiku-5-5,gemini-4-hydrogen pnpm vitest run live` does a small one on this machine's login. On a Mac, add `HARNESS_TEST_KEYCHAIN=1`: the programs may then ask for your keychain.

## Before you offer this to others

This is what we read on 24 December 2026, not legal advice.

- **Anthropic**: a product for others must use API keys or a cloud provider, not claude.ai logins. Its terms say users bring their own key and that you may not resell usage, so ask Anthropic in writing before you host this with your own key. Do not call your product Claude Code.
- **OpenAI**: use API keys. ChatGPT logins are for the person who owns them. Codex calls the interface we use experimental.
- **Google**: a login may serve only the person who owns it, through Google's own unchanged program. That is what login mode does. With keys, we drive the program inside Google's Apache-2.0 Python package directly. Google does not promise that its protocol stays the same, so the version is pinned.
- Claude Code is not open source. Build the sandbox image yourself and do not publish it.

## Develop

`pnpm check` runs lint, types and tests. `pnpm test:sandbox` builds the image and runs the real programs in Docker. On a Mac that is the only place where they run by default, because they may ask for your keychain. [AGENTS.md](AGENTS.md) has the rules of the code, and [docs/extending.md](docs/extending.md) says how to add a harness, a key, a setting or a database.

Apache-2.0. Not affiliated with Anthropic, OpenAI or Google.
