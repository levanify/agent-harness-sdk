# Design

## The goal

A person talks to one assistant and may change the model at any time. Each lab's model runs in that lab's own harness, on a server. What the assistant works on (documents, sites, memory) lives outside the harness, so it is there whichever harness runs.

We do not write an agent loop. We start the labs' programs and translate.

## Three decisions

### 1. The log is the conversation

Each harness has sessions of its own, in its own format, and none can read another's. So the engine keeps an ordered log of events, and a native session is only a cache of it. For each conversation and harness we store:

```ts
type Binding = { sessionId: string; seenSeq: number; fingerprint: string };
```

- On a switch, the harness gets the events after `seenSeq` as text before the user's message. A harness that is new to the conversation, or whose session is gone, gets all of it.
- The text is made by plain code, not by a model. It is free, instant and always the same. Reasoning is left out. Long tool output is shortened, and when the whole does not fit, what matters least goes first.
- The `handoff` event tells the client what was carried and what was not. Nothing is dropped silently.
- `fingerprint` covers the key, the instructions and the tool access. When one changes, the old session no longer fits and a new one starts from the log.
- The binding is removed when a prompt is sent and written again when the turn ends well. A crash in between leaves none, so the next turn starts from the log.

- Images are kept beside the log, which has only references. A harness that takes over gets the newest ten along with the text.

What a switch loses: the other model's reasoning, the full text of long tool output, and the provider's prompt cache.

### 2. Adapters translate, the engine decides

An adapter starts a program and turns its messages into `start`, `delta`, `complete`, `approve`, `question` and `notice`. Everything else is in the engine, once: order, approvals, stopping, time limits, closing what a harness left open. Three adapters cannot then drift apart in how they behave.

What a program sends is read with schemas, in one file for each (`codex-protocol.ts` and so on). A message we do not use is ignored. One that we use and that has changed shape ends that program with an error that names the field, so an update of a harness cannot quietly lose text.

Harnesses are set to ask before every command, change of a file and tool of a server. Claude Code would run harmless commands such as `pwd` without asking, so its adapter tells it not to. The engine answers from policy (`approval: "auto"`, a trusted server, something allowed before) or puts it to the user.

**What a stop means.** A tool that was running when the user stopped is logged as `interrupted`, whatever the harness says about it. Harnesses say that it did not run, and they cannot know: its server may have done the work. The next model is told so.

**What a missing server means.** A server that cannot be reached costs its tools, not the turn, and the user gets a notice. The programs differ here: Codex would start without waiting for its servers, and Antigravity would fail every turn. The adapters make up for that.

**What ends a program.** A session has a scope, and the program lives in it. A stop, a failed start, five idle minutes and the end of the server all close that scope, which asks the program and everything it started to end and then makes them. For a server that is killed and can close nothing, a small shell beside each program waits for the server to go and does the same.

**What is never repeated.** A turn. Not after a crash, not after a lost connection, and not as a stored job: its tools may have done their work already.

One suite, [conformance.ts](../packages/harnesses/test/conformance.ts), runs against all three real programs. A new harness is done when it passes.

### 3. Keys stay outside

A harness runs a model that reads untrusted text, and maybe commands. So it never gets a real key.

The gateway listens on this machine only. A session gets an address such as `http://127.0.0.1:<port>/<token>/model`, which stops working when the session closes. The gateway:

- drops whatever credentials the harness sent and adds the real ones,
- lets through only the methods and paths a turn needs, so a shared key does not open batches or files,
- refuses private addresses, checked at the moment of connecting, unless the operator trusts the host,
- does not follow redirects,
- rewrites tool lists that one of the harnesses cannot read. Antigravity gives up on the whole turn when a tool has `"type": ["string", "null"]`, which is ordinary JSON Schema.

A login has no key to protect, so it goes past the gateway. It is for one person on their own machine.

## Events

Durable events have a `seq`, which is also the SSE id: `turn.started`, `handoff`, `item.completed`, `request.opened`, `request.resolved`, `notice`, `turn.ended`.

Live events have none and are not stored: `item.started`, `item.delta`. On reconnect, the client gets the log after its last `seq`, then each unfinished item once more with its content so far. `item.completed` always has the whole item, so a client that ignores live events is still correct.

An event that cannot be saved stops the turn, which then ends as failed. Going on would show half a conversation.

`applyEvent` in core folds the events into what a chat shows. It is pure, so it works with any UI library.

## Who comes in

The server knows nobody by itself. It asks `People` of `@agent-access/client`, which is Agent Access, your own app, or one owner with a key. What they may do here is our rule, in [people.ts](../packages/server/src/people.ts):

- A conversation's owner is `member:<organization>:<person>`, or `person:<person>` when it is only theirs. Whoever has that among their principals may open it. So it closes when the person leaves, and opens again if they come back. An agent for one organization sees nothing of another.
- Keys and connections belong to the person, in all their organizations.
- An open stream and a running turn are checked again every ten seconds. A turn ends when its person may not open the conversation any more.
- A cookie changes something only when the request says that it comes from our own address.

**Other products.** The gateway asks Agent Access for a pass before each request to a product, and adds it on the way out. A pass is good for ten minutes, and for one product. So a conversation can go on for days, no harness ever holds a pass, and taking back the permission works within minutes. The address of a product comes from Agent Access, so it may be on a private network.

**Credits.** An amount is held before a turn with a shared key, and settled with what the harness counted. When a turn ran but its use never became known, all that was held is taken. A turn that failed before the model ran costs nothing. A turn can cost more than was held: the next one is then refused if nothing is left.

## The sandbox

The harness runs inside, and the engine, the log and the keys stay outside. A small [worker](../packages/harnesses/src/sandbox/worker.ts) in the container runs the same adapter and speaks JSON lines over stdin and stdout.

HTTP goes the same way: the worker opens a local port, sends requests over stdout, and the server passes them to the gateway. So the container has **no network**, and any sandbox that can hold stdin and stdout open will do. When the server dies, stdin closes and the container ends by itself.

What comes out of a sandbox is checked against a schema, because any command in there can write to that stream. It is limited in size, and can reach only its own session's part of the gateway.

This is where an Agent Sandbox SDK would plug in:

```ts
interface Sandbox {
  start(folders: { workspace: string; home: string }): Promise<SandboxProcess>;
}
```

## Storage

`Store` in [parts.ts](../packages/core/src/parts.ts) is all that the engine asks of a database. [ports.ts](../packages/core/src/ports.ts) has it for programs with promises. [store-contract.ts](../packages/core/test/store-contract.ts) says what it must do, and runs against both the memory store and Postgres.

[store.ts](../packages/server/src/store.ts) keeps it in Postgres, through `@agent-kit/database`: on a server, or built into this process. Both run the same SQL and the same tests.

- **The order of events.** A client says which event it had last, and gets what came after. So whoever can see event 8 must be able to see 7, for ever. Every change of a conversation takes a lock on that conversation first, and holds it until it is committed. Numbers are then given in the order in which events become visible, without gaps, also when two servers write.
- **An answer that got lost.** A server can save something and lose the connection before it says so. The end of a turn is tried again, so the store ends each turn only once and gives back the first end. Another event that was saved but never published leaves a gap in the stream. `feed.ts` sees it and reads the log.
- **Whose it is.** Each conversation has its owner, and its organization in a column of its own. Null means that it belongs to the person alone. Keys and connections belong to the person.
- **Images** are files of `openFiles`: in the database, or in a bucket when one is set. Each hour the server removes from the bucket what nothing refers to any more.

[database.ts](../packages/server/src/database.ts) has the list of steps that make the tables. The missing ones run in one transaction when the server starts. A server refuses a database from a newer server. [old-sqlite.ts](../packages/server/src/old-sqlite.ts) reads the SQLite file of v0.4.1 and older, once. It refuses one from before Agent Access, whose users nobody can match.

## Security model

| Who                            | What we rely on                                                                                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One user against another       | Agent Access, or your app, says who they are. Every request is checked against the conversation's owner. Someone else's looks like it does not exist                   |
| A stolen database              | Keys and MCP headers are encrypted with AES-256-GCM under `HARNESS_MASTER_KEY`. **Conversations are not encrypted**                                                    |
| A prompt injection             | Approvals, no shell by default, no key within reach                                                                                                                    |
| A hostile command in a sandbox | No network, no privileges, its own folder only. The container shares the kernel. For strangers' code use gVisor (`HARNESS_SANDBOX_RUNTIME=runsc`) or a virtual machine |

Known limits:

- **In `workspace` mode, approvals guard against mistakes, not against hostile code.** A command that the user has allowed can find the session's gateway address and call the connected MCP servers without asking again. It cannot get the key, or reach another session. Connect only what the conversation needs, with keys that can do only that.
- Without a sandbox, harnesses run as the server's own user. They have no shell or file tools then, unless the operator sets `HARNESS_UNSAFE_WORKSPACE_TOOLS`.
- With `HARNESS_UNSAFE_WORKSPACE_TOOLS` on Linux, Antigravity still wraps each command in a sandbox of its own. Where the system does not allow user namespaces (Ubuntu 24.04, most containers) its commands fail with "operation not permitted". Use our sandbox instead, which does not need them.
- On a Mac, the labs' programs may look into the keychain of whoever runs the server, and a window then asks for it. The adapters turn that off where a program has a setting for it, which is Codex only. In our Docker sandbox there is no keychain.
- Reading files in the workspace: Claude Code does not ask, Antigravity does.
- Without a sandbox, a command that opens a process group of its own, such as one that starts a service, goes on after a stop and after the end of the server. What ends a program ends its group. In a sandbox everything ends with the container.
- Disk use in a sandbox is not limited.
- Workspace conversations stop working when the operator takes the sandbox away. They never fall back to the host.
- Claude's background commands are off. Claude Code answers by itself when one ends, and that answer would be taken for the next turn's.
- After a change of `HARNESS_MASTER_KEY`, users enter their keys and connections again.
- Gemini with a login runs in another program than Gemini with a key: `agy`, over the Agent Client Protocol. Google's `localharness`, which gives finer control, takes only keys. `agy` ignored the rules in its settings that should turn off its shell, so it runs as an agent with a list of allowed tools, and the adapter refuses whatever else it asks for. By default it gives the model one tool that calls all MCP tools, with nothing that describes their arguments. Gemini then left out large ones: 3 of 4 requests for a whole web page came with no files. The adapter therefore asks each server for its tools and marks every one as `eager`, which makes it a tool of its own. The same request then worked 4 times of 4.
- With `HARNESS_LOGIN`, Claude and Codex keep their sessions in your own `~/.claude` and `~/.codex`. Deleting a conversation here does not remove those.
- With `HARNESS_LOGIN`, Claude Code tells the model the email address of that login, and has no setting against it. With a key it does not. One more reason why a login is for its owner only.
- The server does not limit how often a user may call it. Put that in front.
- Nor does it limit how much waits in its memory for somebody who follows a conversation and reads slowly.

## Not in this version

- Codex on Amazon Bedrock, Claude on Vertex or Foundry, Gemini on Vertex.
- Files other than images. PNG, JPEG and WebP work; GIF does not, because Gemini does not read it.
- Images that a tool returns reach the model, but clients see only its text.
- Sharing a conversation. `send` would have to say who speaks, and whose keys and products are used.
- OAuth sign-in to MCP servers outside Agent Access. They need a key or token.
- More than one copy of the server. Running turns, open questions and the stream are in the memory of one process. A second copy could read the conversations, but not stop, answer or follow a turn of the first. It would also end that turn when it starts, because it takes it for one that a crash left open.
- A finished hosted service: limits for each user. Agent Access has sign-up and billing.
