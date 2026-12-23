# Prior art: wrapping several native agent harnesses

Researched 2026-12-24 for Agent Harness SDK. Code was cloned shallowly and read, never run.

**How to read the evidence.** `repo:path` is a path in the commit listed in [Sources](#sources). `repo#123` is a GitHub issue. Issue contents are what the reporter wrote; I did not reproduce any of them. **[unverified]** marks a claim that rests only on a vendor page, a changelog title or a search summary. **[proposal]** marks my own judgement.

## 1. Findings that change the plan

1. **HarnessRouter already sells most of this idea.** It is self-hosted, Apache-2.0, bring-your-own-key, has a managed cloud, and puts 36 harnesses (Claude Code, Codex and Gemini CLI among them) behind one OpenAI Responses-compatible API. The repo was created 2026-08-09 and has about 4,800 stars. "One API over many harnesses, self-hosted" is therefore not a differentiator.
2. **What I did not find in any product:** all of the following together: an embeddable TypeScript library, the labs' own SDK interfaces rather than one-shot CLI runs, Antigravity, live approvals, keys passed per call, one remote MCP list for every harness, and switching harness inside one conversation with a report of what was lost.
3. **T3 Code is the only product I found that switches harness inside a thread and handles returning to an earlier harness.** Its algorithm and its bug list are the most useful material here. HumanLayer, Conductor, HarnessRouter and TanStack AI start a new session with a pasted transcript or summary.
4. **Two teams built a large universal event schema and then removed it** (Rivet, and T3 Code V1). Small, item-based models survived.
5. **Compatibility:** own the log format, ship a converter to the Vercel AI SDK UI message stream first, treat AG-UI as an optional second converter, and use ACP only inside the Antigravity adapter.

## 2. Who already does this

| Product | What it is | Overlap with us | Gap |
|---|---|---|---|
| **HarnessRouter** (Unified Harness Protocol, UHP) | Python gateway and runner in a container, plus cloud | One API, BYOK, MCP servers, sessions, streaming, self-host | No occurrence of "antigravity" in the repo. A session keeps one harness: continuing with another gives 409 `harness_mismatch` (`harnessrouter:protocol/versions/2026-10-19/errors.md` l.72). MCP is set on the saved harness; per-request grants are ruled out (`tasks.md` l.144). Claude runs as `claude -p --dangerously-skip-permissions` (`runner/server.py` l.4557), so there are no live tool approvals. Keys are configured per workspace; I found no per-request key. #25 (open) lists the limits of one process per turn |
| **Vercel AI SDK `HarnessAgent`** | Experimental TypeScript library with adapters for Claude Code, Codex, OpenCode, Pi, ACP and others | Closest library; approvals, questions, MCP, resume | A session is bound to one harness, and earlier UI messages are not replayed (`vercel-ai:content/docs/03-ai-sdk-harnesses/02-harness-agent.mdx`). A sandbox session is required in V2. Antigravity is an open request (#25990, 2026-12-08) |
| **T3 Code** | Coding app with a local server | Best adapters and handoff | An app, not an SDK; coding-specific |
| **TanStack AI** | Library with Claude Code, Codex, Grok Build, OpenCode and ACP adapters | Embeddable, resumable streams | Uses one-shot runs in a sandbox. Without a native session id it flattens history to text and drops tool activity (`tanstack-ai:packages/ai-codex/src/messages/prompt.ts` l.22-60). Codex approvals have no UI path (`docs/adapters/codex.md` l.394) |
| **Upstash Box** | Hosted sandbox API | `harness` field with Claude Code, Codex, OpenCode, Cursor and Antigravity; your key ([docs](https://upstash.com/docs/box/overall/agent)) **[unverified]** | Docs do not say whether history or MCP carries over a harness change. The Antigravity harness auto-approves every tool. Self-hosting not stated |
| **HumanLayer** | Team app for coding agents | Claude Code to Codex handoff and back, with the full transcript | Creates a new session; not an SDK |
| **Conductor** | Desktop app | Changing agent opens a new tab; at some point with a summary ([changelog](https://www.conductor.build/changelog)) **[unverified]** | App, closed source |
| **LiteLLM lite-harness** | Preview; Claude Agent SDK message format for all harnesses | `harness` option for Claude Code, Codex, Pi | Unpublished, last commit 2026-06-02 |
| **Omnara** | Self-hostable managed agent platform | Very good event API | Now runs its **own** loop (`omnara:internal/harness`), not the labs' harnesses |
| **Cloudflare Agents** | Claude Code in a container driven by a Durable Object; Codex as example code ([docs](https://developers.cloudflare.com/agents/harnesses/claude-code/)) **[unverified]** | Key stays outside the container | Experimental, Cloudflare only, no approvals described |
| **OpenAI Agents API** | Hosted Codex harness, public beta since September 2026 ([docs](https://developers.openai.com/api/docs/guides/agents-api)) **[unverified]** | Native harness behind HTTP | One lab |
| **AWS AgentCore harness** | Managed harness built on Strands ([post](https://aws.amazon.com/blogs/machine-learning/amazon-bedrock-agentcore-harness-is-now-generally-available-go-from-idea-to-production-grade-agent-in-minutes/)) **[unverified]** | Many models | Not the labs' harnesses |

**Risk.** The gap is real but narrow. HarnessRouter already accepts imported history on a new session (`input_history`), so it could add switching quickly, and an Antigravity adapter for the AI SDK is already requested. The defensible part is handoff quality and native interaction, not the router.

## 3. Concept comparison

| Concept | T3 Code V2 | AI SDK Harness V2 | ACP v2 (preview) | AG-UI 1.0 | Codex app-server | UHP (HarnessRouter) |
|---|---|---|---|---|---|---|
| **Session** | App thread owns the conversation; provider thread is a reference | `HarnessAgentSession`, bound to one harness | `session/new`, `session/resume` | `threadId` | thread: start, resume, fork | Named by the previous response id |
| **Turn** | `turn.terminal` is the only end | `finishTurn()`, not a stream part | `state_update`: running, idle, requires_action | Run started, finished, error | `turn/started`, `turn/completed` | Response with one terminal event |
| **Item** | `turn_item.updated`, whole record upserted | Typed stream parts | Upsert by id | Start/end pairs per kind | `item/started`, `item/completed` | `output_item.added`, `.done` |
| **Delta** | Message updates; `command_output.delta` not persisted | `*-delta` | `*_chunk` | `*_CONTENT`, `*_ARGS` | One notification per item kind | Responses-style deltas |
| **Tool call** | Item kinds for command, file, search, dynamic tool | `tool-call` with native name plus canonical metadata | `tool_call_update` | `TOOL_CALL_*` | Item kinds, including MCP | `function_call` and output |
| **Approval** | Durable runtime request | Policy plus approval request | Permission request with agent-supplied options | Run ends as an interrupt; client starts a new run | Server-to-client request in the turn | None for tools |
| **Question** | Same request type, `user_input` | One built-in tool, `askUserQuestions` | Elicitation | Interrupt | `item/tool/requestUserInput`, MCP elicitation | `input_request`; the turn ends and the answer starts the next |
| **Usage** | Shared token usage type | Per step and turn, plus raw | `usage_update`; per-turn tokens unstable | Token counts by entry | `total` and `last` on every update | `null` when unknown, never a made-up zero |
| **Error** | 6 classes with `retryable`, `resetAt` | Finish reason plus error | Stop reason | `RUN_ERROR` | `codexErrorInfo` enum, 20+ values | `code`, `detail.reason` |
| **Capabilities** | About 60 flags in 12 groups | 7 booleans; unsupported call throws | Negotiated at `initialize` | Discovery; absent means unknown | `experimentalApi` opt-in | Capability document |

Sources: `t3code:packages/contracts/src/orchestrationV2.ts` (capabilities l.375-522, requests l.1613, failures l.2007, items l.2240+) and `packages/provider-core/src/server/ProviderAdapter.ts` l.170-340; `vercel-ai:packages/harness/src/v2/`; `acp:docs/protocol/v2/`; `ag-ui:sdks/typescript/packages/core/src/generated/types.ts` l.9-41; `codex:codex-rs/app-server-protocol/src/protocol/common.rs` l.2026-2290 and `v2/shared.rs` l.76; `harnessrouter:protocol/versions/2026-10-19/`.

### Notes on the others

- **Rivet sandbox-agent.** Version 0.1.x had 11 universal event types, with `synthetic` and `source` markers for events the daemon made up. Coverage was uneven across agents. In February 2026 it deleted the schema and moved to ACP (`sandbox-agent:sandbox-agent/research/acp/00-delete-first.md`, `friction.md`). Its own notes list what ACP lacked at the time, including questions.
- **Pi.** One loop over many models, which we are not building. Worth copying: when the model changes, `pi-mono:packages/ai/src/api/transform-messages.ts` drops the other model's reasoning, strips signatures, rewrites tool ids, gives orphaned tool calls a synthetic error result, and skips errored or aborted assistant messages.
- **OpenCode.** It types events as durable or ephemeral. All `*.delta` events are ephemeral and the finished text is durable (`opencode:packages/schema/src/session-event.ts`). A `log.synced` marker tells the reader when replay has reached live (`event-log.ts`).
- **Omnara.** Saved events have a `sequence` used as the SSE `id`; deltas are previews that the final event replaces (`omnara:docs/events/streaming.mdx`).

## 4. Switching harness mid-conversation

| Product | Method | What is lost |
|---|---|---|
| T3 Code | Same thread. New target gets a budgeted selection of full history; a returning target gets only what it missed | Reasoning, attachments, raw tool state, most tool arguments and results, and items over the cap |
| HumanLayer | New session; full transcript as text, tool calls optional (`humanlayer:apps/riptide-api/src/orpc/api/sessions/handoff.ts`). Requires the source to be idle or interrupted | Middles of tool texts over 4,000 characters; transcripts are capped at 200,000 characters by default (`apps/riptide-api/src/lib/render-conversation-transcript.ts` l.12-23) |
| HarnessRouter | Not in a session. The client can start a new one with earlier messages, or branch. Text goes in a `<conversation_so_far>` block, whole (`gateway/app.py` l.16944) | Everything except user and assistant text |
| TanStack AI | No native session id means a "Previous conversation" text block | Tool activity, non-text parts |
| Rivet | On restore, recent events as text; defaults 50 events and 12,000 characters | Older events |
| AI SDK | None | Not supported |
| Conductor | New tab, summary **[unverified]** | Unknown |

### T3 Code in detail

- **Choice.** Same driver and same continuation key: continue natively. Otherwise create or resume the target and hand off (`ProviderSessionTransitionPolicy.ts`). A target with no native thread gets `full_thread_summary`; one that ran earlier gets `delta_since_target_last_seen` (`Orchestrator.ts`, about l.3500-3560).
- **It is not an LLM summary.** Despite the name, it selects intact items. Default cap 16,000 tokens and 64,000 bytes. Priority: latest user instruction, latest assistant message, first user instruction, latest activity, then the rest from newest to oldest. Command output keeps its last 2,000 characters (`handoffBudget.ts`).
- **Loss is recorded.** Omitted item ids are listed, and the agent can fetch them through T3's own MCP tool.
- **Delivery.** Codex receives real history through `thread/inject_items`, which takes raw Responses API items (`codex:.../v2/thread.rs` l.1987). Other harnesses get text before the user message.
- **Crash safety.** Delivery is saved as pending first. If a pending delivery is found later, T3 cannot know whether it landed, so it replaces the native thread.

## 5. Stream resume

| Product | Pattern |
|---|---|
| T3 Code | Client sends `afterSequence`. Up to 128 events and 1 MiB are replayed; otherwise a snapshot carrying its sequence (`ThreadStream.ts` l.33-140) |
| Omnara | SSE `id` is the sequence; `Last-Event-ID` or `after_sequence`; deltas are not replayed |
| OpenCode | `after` and `follow` on a durable log, with a synced marker (experimental endpoint) |
| Codex | On resume, sends `item/started` for each unfinished item, including text streamed so far and the last 20,000 characters of command output (`codex:codex-rs/app-server/README.md`, "Rejoining a running thread") |
| UHP | Sequence restarts at 0 per response; re-read the stored response; `Last-Event-ID` optional |
| AI SDK | Bring your own Redis; full replay. A client abort is only a disconnect, so stopping needs its own endpoint |
| TanStack AI | Durable log adapter plus a GET handler |
| ACP, AG-UI | ACP's HTTP transport is a draft without sequencing. AG-UI has a `resumable` flag, but I found no specified mechanism |

**Recommendation [proposal].** Combine Omnara and Codex:

- Finished items and turn changes go in a durable log. `seq` is per conversation and is the SSE `id`.
- Deltas carry no `id` and are not stored.
- On connect, replay log events after `Last-Event-ID`, then send `item.started` for each open item **with its content so far**, then go live. Clients replace an item by id, so no separate snapshot event is needed.
- A disconnect never cancels a turn. Interrupt is its own endpoint. Sending a message takes an idempotency key.
- Initial page load reads completed items over plain GET, then opens the stream from the returned `seq`.

## 6. Capabilities

T3's list grew to about 60 flags, and #15013 reports code asserting optional methods instead of checking them. The AI SDK gets by with 7 and throws at the boundary. AG-UI treats a missing flag as unknown, which leaves the client guessing.

**Recommendation [proposal].** A static record per adapter, returned by `GET /harnesses`, holding only what changes the client's behaviour. Start with `steer`, `approvals`, `questions` and `imageInput`. All are required booleans. Calling an unsupported feature fails before the turn starts. Whether a harness can inject history is an adapter detail and is not exposed.

## 7. Protocol choice for web clients

- **Vercel AI SDK UI message stream: yes, first.** `useChat` consumes it, and it already has tool, reasoning and approval chunks (`vercel-ai:packages/ai/src/ui-message-stream/ui-message-chunks.ts`). Its approval chunk can appear while the turn stays open, which fits live Claude and Codex callbacks. Keep it a pure function over our events. Our handoff record goes in a `data-handoff` part.
- **AG-UI: later, if someone asks.** It is a stable 1.0 with adapters for Claude Agent SDK and Antigravity. Its human-in-the-loop model ends the run and starts another, so an approval that is a live callback has to be parked between runs. AG-UI's Antigravity adapter does this and reports testing parks of 45 and 180 seconds (`ag-ui:integrations/antigravity/python/README.md`).
- **ACP: internal only.** T3 drives Antigravity through Google's `agy acp` over a shared ACP client. ACP cannot be our log or public API: I found no way to import another agent's history, no server sequence, unstable per-turn token usage, and vendor data hidden in `_meta`. Borrow its upsert-by-id rule and agent-supplied permission options.
- **UHP: do not adopt, but keep the door open.** Its Responses-compatible shape is attractive, yet it has no tool approval event and it fixes one harness per session.

## 8. Mistakes to avoid

| Mistake | Evidence | Rule for us |
|---|---|---|
| Handing over an unfinished reply as finished | `t3code#41564` | Only items with a completion event enter a handoff |
| Injecting history before setting permissions | `t3code#46032`: stale sandbox policy stuck to the Codex thread | Start the thread with final model, permissions and MCP, then inject |
| Silent loss | `t3code#59186` (middle cut without warning), `#61530` (results dropped, reported as 0 omitted) | Return omitted and truncated ids on `turn.started` |
| Treating host-written text as the user's | `t3code#54901` (a synthetic "continue" displaced the real instruction); `vercel-ai#25589` (Claude Code counted relayed text as the user's) | Never log host text as a user message; mark it synthetic where the SDK allows |
| Resending history in events | `t3code#62889`: about 3.3 MB per handoff | Events carry ids, not the payload |
| Ending the turn while background work runs | `vercel-ai#24831`, `#25833` | The adapter waits for, or stops, work it started before `turn.ended` |
| Turn never ends after a broken stream | `claude-agent-acp#825` | Each adapter guarantees one `turn.ended`, on every path |
| Wrong usage totals on resume | `TanStack/ai#2222`, `claude-agent-acp#390`, `codex-acp#447` | Define usage as this turn only; use `null` when unknown |
| Losing the MCP server name | `vercel-ai#21582` | `server` is a separate field |
| Missing a feature silently with an API key | `vercel-ai#23807`: Codex web search vanished with a custom provider | Test every advertised feature with API-key auth, our only mode |
| Config fingerprint from unsorted JSON | `vercel-ai#21954`: key order restarted the thread and lost history | Hash canonical JSON |
| Assuming native resume works | `HarnessRouter#712`: a cut first turn left a different native id | Save the native id when announced; if resume fails, do a full handoff |
| MCP credentials stale after a switch | `t3code#42544`, `#37000`, `#16565` | Rebuild MCP config with fresh tokens for every turn |
| Hiding a usage limit as a generic error | `t3code#60302` | Separate `usage_limit` from `provider` |
| Renaming native tools | AI SDK dropped its renamed aliases in V2 (`content/docs/03-ai-sdk-harnesses/09-migrating-from-v1-to-v2.mdx`) | Keep native names |
| Adapters are not thin | T3's `ClaudeAdapter.ts` is 19,101 lines and `CodexAdapter.ts` 11,603 | Budget most effort there; test with recorded real streams, as T3 does |

## 9. Licences

I checked licence files, not every file header. This is not legal advice.

| Licence | Repos |
|---|---|
| MIT | T3 Code (separate `TRADEMARK.md`), AG-UI, Pi, OpenCode, TanStack AI |
| Apache-2.0 | AI SDK, ACP and its Claude and Codex adapters, Rivet, Omnara, HumanLayer, HarnessRouter, Codex |
| No licence file | lite-harness (only its TypeScript `package.json` says MIT), so do not copy |

MIT needs the copyright notice kept. Apache-2.0 also needs changes marked and any `NOTICE` carried over. Best candidates to borrow: T3's `handoffBudget.ts` and `decideThreadResume`, and Pi's `transform-messages.ts` rules.

## 10. Recommended event union [proposal]

It type-checks under `tsc --strict`. It has not been tried against live harness streams.

```ts
type HarnessId = 'claude' | 'codex' | 'antigravity'

type Item =
  | { type: 'message'; id: string; role: 'user' | 'assistant'; text: string }
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'tool'; id: string; name: string; server?: string // MCP server, if any
      input: unknown; output?: unknown; error?: string }

type Request =
  | { type: 'approval'; id: string; itemId?: string; title: string
      options: { id: string; label: string; kind: 'allow_once' | 'allow_always' | 'reject' }[] }
  | { type: 'question'; id: string
      questions: { id: string; text: string; multiple: boolean; freeText: boolean
                   options: { id: string; label: string; description?: string }[] }[] }

type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number } // this turn only

type HarnessError = {
  code: 'auth' | 'usage_limit' | 'rate_limit' | 'context_overflow'
      | 'invalid_request' | 'provider' | 'transport' | 'unknown'
  message: string
  retryable: boolean
}

type TurnResult =
  | { status: 'completed' }
  | { status: 'interrupted' }
  | { status: 'failed'; error: HarnessError }

type Handoff = { mode: 'full' | 'delta'; from: HarnessId
                 omittedItemIds: string[]; truncatedItemIds: string[] }

// Durable. seq is per conversation and is the SSE id.
type LogEvent = { seq: number; time: string; conversationId: string; turnId: string } & (
  | { type: 'turn.started'; harness: HarnessId; model: string; handoff?: Handoff }
  | { type: 'item.completed'; item: Item; status: 'completed' | 'failed' | 'declined' | 'interrupted' }
  | { type: 'request.opened'; request: Request }
  | { type: 'request.resolved'; requestId: string; outcome: 'answered' | 'declined' | 'cancelled' }
  | { type: 'turn.ended'; result: TurnResult; usage: Usage | null }
)

// Live only. No seq, never stored.
type LiveEvent = { conversationId: string; turnId: string } & (
  | { type: 'item.started'; item: Item }   // may repeat on reconnect, with content so far
  | { type: 'item.delta'; itemId: string; field: 'text' | 'input' | 'output'; delta: string }
)

type HarnessEvent = LogEvent | LiveEvent
```

Rules:

1. `item.completed` holds the whole item and replaces anything streamed.
2. The user's prompt, and any steering message, is logged as an `item.completed` user message.
3. Exactly one `turn.ended` per turn. Before it, the adapter completes every open item and resolves every open request.
4. One active turn per conversation.
5. Native payloads go to debug logs, not into events.

Left out until a client needs them: plans, subagents, compaction notices, file-change items, sources, title updates and steps. Claude, Codex and Antigravity differ most on these, and much of the work can still show as a `tool` item. Attachments need a decision before v1, because `message` is text only here.

## 11. Recommended handoff algorithm [proposal]

Our log is the conversation. A native session is a cache.

Stored per binding, keyed by conversation, harness and credential fingerprint:
`{ nativeSessionId, lastSeenSeq, delivery: 'none' | 'pending' | 'delivered' }`.

For each user message:

1. **Lock.** If a turn is running, reject, or interrupt it and wait for `turn.ended`. Log the user message.
2. **Pick the path.** Find the binding for the target harness.
   - None, or `delivery` is `pending`, or native resume fails: new native session, mode `full`.
   - Found and nothing is newer than `lastSeenSeq`: plain resume, no handoff.
   - Found but other harnesses ran since: resume, mode `delta`, using items after `lastSeenSeq`.
3. **Configure first.** Start or resume with the final model, permissions and the same MCP list with fresh credentials.
4. **Build the context** with plain code, no LLM call:
   - Use only `item.completed` events. Leave out reasoning. Label anything from an interrupted or failed turn.
   - Include everything if it fits the budget.
   - Otherwise keep, in order: latest earlier user message, latest assistant message, first user message, latest tool results, then the rest from newest to oldest. Present the result in its original order.
   - Shorten long tool output to its tail. Record every omitted and shortened id.
5. **Deliver.** Save `pending`. For Codex use `thread/inject_items` with user and assistant messages, tool activity as text. For Claude and Antigravity put one delimited block before the new message, saying it is earlier conversation and not new instructions. Escape the delimiter and leading slash commands inside it.
6. **Report.** Emit `turn.started` with `handoff`, then run.
7. **Commit.** Once the harness accepts the prompt, set `delivered`. At `turn.ended`, set `lastSeenSeq` to that event's `seq`. If the outcome is unknown, for example after a crash, drop the binding; the next turn does a full handoff.

**What the user loses on a switch:** hidden reasoning, exact tool-call structure, prompt cache, harness-only state (goals, plans, loaded skills, background work), and items over the budget. The same remote MCP servers make up for some of it, because documents and memory live outside the harness.

**Budget.** T3's 16,000-token default suits coding, where files hold the state. In a web chat the conversation is the state, so I suggest up to half of the target model's context window for messages and 2,000 characters per tool output. HumanLayer allows far more than T3: 200,000 characters per transcript and 4,000 per tool text, always keeping the opening request. This needs measuring.

**Later, if measurements show need:** a `read_history(itemIds)` MCP tool so the agent can fetch omitted items, as T3 does.

## 12. Still to verify

- Whether Claude Agent SDK can load foreign history as real messages through its session store. T3 uses text. AG-UI's Claude adapter mentions a native `sessionStore` but only to restore Claude's own sessions.
- Whether the Claude `isSynthetic` flag (named in `vercel-ai#25589`) suits the history block.
- Whether `agy acp` works fully with only a Gemini API key, remote MCP with headers, resume, and live permission requests. T3's docs list key auth and need version 1.5.1 or later.
- Whether a native session can resume under a different API key from the same lab. The design assumes not.
- How long Claude and Codex tolerate an unanswered approval.
- HarnessRouter Cloud, Upstash Box, Conductor and Cloudflare behaviour, which I know only from their pages.

## Sources

| Short name | Repo | Commit | Date |
|---|---|---|---|
| t3code | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) | 4e92abc0 | 2026-12-23 |
| vercel-ai | [vercel/ai](https://github.com/vercel/ai) | a645390 | 2026-12-22 |
| harnessrouter | [HarnessRouter/harnessrouter](https://github.com/HarnessRouter/harnessrouter) | fb65262 | 2026-12-23 |
| tanstack-ai | [TanStack/ai](https://github.com/TanStack/ai) | 83bffc2 | 2026-12-23 |
| acp | [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) | e4c973c | 2026-12-23 |
| claude-agent-acp | [agentclientprotocol/claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) | ddd49f4 | 2026-12-23 |
| codex-acp | [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) | a811b83 | 2026-12-23 |
| ag-ui | [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui) | 3e07a3d | 2026-12-22 |
| sandbox-agent | [rivet-dev/sandbox-agent](https://github.com/rivet-dev/sandbox-agent) (old schema at tag v0.1.6) | 7a46bf3 | 2026-12-22 |
| pi-mono | [badlogic/pi-mono](https://github.com/badlogic/pi-mono) | f17e57c | 2026-12-23 |
| opencode | [sst/opencode](https://github.com/sst/opencode) | 8b409233 | 2026-12-23 |
| codex | [openai/codex](https://github.com/openai/codex) | 481ab93 | 2026-12-23 |
| omnara | [omnara-ai/omnara](https://github.com/omnara-ai/omnara) | 8e09e96 | 2026-12-22 |
| humanlayer | [humanlayer/humanlayer](https://github.com/humanlayer/humanlayer) | 4537129 | 2026-12-20 |
| lite-harness | [LiteLLM-Labs/lite-harness](https://github.com/LiteLLM-Labs/lite-harness) | 6b0f8b3 | 2026-06-02 |
