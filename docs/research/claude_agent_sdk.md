# Embedding the Claude Agent SDK (TypeScript) in a multi-tenant server

Researched 2026-12-24 against `@anthropic-ai/claude-agent-sdk@0.3.357` (bundles Claude Code 2.1.357).

How each claim is marked:

- **[live]**: seen in a probe on macOS arm64 / Node 22 with `claude-haiku-5-5` and an existing login.
- **[mock]**: seen against a local mock of the Messages API with dummy credentials. This proves what the client sends and does, not how a real provider answers.
- **[dts:N]**: line N of `sdk.d.ts` in that package version.
- **[doc]**: stated in Anthropic's docs, with the page path under `https://code.claude.com/docs/en/`. Not tested here.
- **UNVERIFIED**: inference, or something not tested.

## 0. Recommended integration

1. One `query()` per active conversation, in **streaming-input mode** (an async iterable prompt). It keeps one process across turns and is needed for `interrupt()`, `setModel()` and the other control methods.
2. One OS process per conversation is forced by the SDK. Make the container or VM the tenant boundary, because the options below are configuration, not a sandbox.
3. Start from this option set:

```ts
const q = query({
  prompt: inputIterable,                       // yields SDKUserMessage
  options: {
    cwd: tenantWorkdir,
    env: {                                     // REPLACES process.env, so list everything
      PATH, HOME: tenantHome, LANG,
      CLAUDE_CONFIG_DIR: tenantConfigDir,
      CLAUDE_CODE_PROJECT_DIR_NAME: conversationNamespace, // stable session key across hosts
      ANTHROPIC_API_KEY,                       // or one provider block from section 5
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',   // hide credentials from Bash and hooks
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
    },
    model, effort,
    thinking: { type: 'adaptive', display: 'summarized' },
    systemPrompt,
    settingSources: [],                        // no user/project/local settings, hooks or CLAUDE.md
    strictMcpConfig: true,                     // only the MCP servers passed here
    settingsDelivery: 'initialize',            // keep settings off the command line
    verbatimPrompts: true,                     // no @file expansion or /slash dispatch from user text
    permissionMode: 'default',                 // set it: omitted may start in 'auto'
    canUseTool,
    tools: ['Read', 'Edit', 'Bash', 'AskUserQuestion'],   // restricts the built-in set
    mcpServers: { shop: { type: 'http', url, headers: { Authorization: `Bearer ${t}` } } },
    allowedTools: ['mcp__shop__*'],            // auto-approves; bypasses canUseTool
    includePartialMessages: true,
    maxTurns: 50, maxBudgetUsd: 5,             // there is no default turn cap
    sessionStore,                              // alpha API; mirrors the transcript off-host
    title: conversationTitle,                  // see "extra model call" in section 8
    stderr: log,
  },
});
```

4. Run your own watchdog. The SDK has no turn timeout.
5. Get a written answer from Anthropic on section 5.5 before launch.

## 1. query() and Options

`query({ prompt: string | AsyncIterable<SDKUserMessage>, options? }): Query`. `Query` extends `AsyncGenerator<SDKMessage, void>` [dts:3551].

| | String prompt | Streaming input |
|---|---|---|
| Turns | one, then the process exits | many in one process |
| `interrupt`, `setModel`, `setPermissionMode`, `setMcpServers`, ... | not supported | supported [dts:3551] |
| After an error result | the iterator **throws** | the iterator **continues**; the next turn worked [live, 16] |

The last row was tested with an interrupt. Other error types in streaming mode are UNVERIFIED.

Input message:

```json
{"type":"user","message":{"role":"user","content":"text or content blocks"},"parent_tool_use_id":null,"uuid":"<uuid>"}
```

Send the next message only after the previous `result` if you want one result per message. A message sent mid-turn can be folded into the running turn [doc: agent-sdk/streaming-vs-single-mode].

### Options that matter on a server (type at dts:1846)

| Option | Server guidance |
|---|---|
| `cwd` | Tool root, and the default session storage key. Must exist. |
| `env` | **Replaces** the child environment. Omit it and the child inherits all your server's secrets. |
| `model`, `fallbackModel` | Full id. `fallbackModel` takes a comma-separated list. |
| `effort` | `low`, `medium`, `high`, `xhigh`, `max` [dts:822]. An unsupported level drops to the highest supported one below it [doc: model-config]. |
| `thinking` | `adaptive`, `enabled` or `disabled` [dts:11921]. Left unset, thinking deltas arrive with **empty text** [live, 03]. Set `display:'summarized'` to show reasoning. |
| `systemPrompt` | string, string[] with `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`, `{type:'preset',preset:'claude_code',append}`, or `{type:'custom',...}`. The recorded prompt may be reused on resume, so a changed `append` can be ignored until compaction. |
| `settingSources` [dts:2718] | Omitted loads user, project and local settings, **including their hooks**. Use `[]`. Include `'project'` only if you want CLAUDE.md. |
| `strictMcpConfig` [dts:2767] | Ignore MCP servers from anywhere but `mcpServers`. |
| `mcpServers` | HTTP: `{type:'http',url,headers?,timeout?,alwaysLoad?,tools?}` [dts:1466]. |
| `mcpServersDelivery` [dts:2332] | Default `'initialize'`: headers go over stdin. Confirmed absent from argv [mock]. |
| `settingsDelivery` [dts:2700] | Default `'argv'`: inline `settings` and `sandbox` appear in `ps`. Confirmed [mock]. Use `'initialize'` (CLI 2.1.327+). |
| `tools` | Limits which built-ins exist. `[]` gives none. |
| `allowedTools` | Auto-approves. It does **not** restrict, and it hides those tools from `canUseTool`. |
| `disallowedTools` | Removes or denies. |
| `permissionMode` [dts:2369] | `default`, `acceptEdits`, `bypassPermissions`, `plan`, `dontAsk`, `auto`. Bypass also needs `allowDangerouslySkipPermissions` and is refused as root [mock, Linux]. |
| `permissionPrompts` [dts:2395] | `'host'` or `'none'`. |
| `canUseTool` [dts:1914] | Section 3. |
| `hooks` | In-process callbacks (PreToolUse and others). They run before every permission rule. |
| `resume`, `sessionId`, `forkSession`, `resumeSessionAt` [dts:2490] | Section 4. |
| `persistSession` [dts:2157] | `false` writes no transcript, so no resume. Conflicts with `sessionStore`. |
| `sessionStore`, `sessionStoreFlush` [dts:2177], `loadTimeoutMs` | Alpha. Section 4. |
| `maxTurns` | No default. A loop ran unbounded until killed [mock]. |
| `maxBudgetUsd` [dts:2275] | Per `query()` call. Ends with `error_max_budget_usd` [doc]. |
| `includePartialMessages` [dts:2202] | Needed for `stream_event` deltas. |
| `outputFormat` [dts:2350] | `{type:'json_schema',schema}`; result carries `structured_output` [live, 10]. |
| `verbatimPrompts` [dts:2236] | Section 8. |
| `sandbox` [dts:2611] | OS sandbox for Bash. Linux needs `bubblewrap` **and** `socat`; if missing, the session refuses to start [mock, Linux]. |
| `spawnClaudeCodeProcess` [dts:2910] | `(SpawnOptions{command,args,cwd,env,signal}) => SpawnedProcess` [dts:11697]. The hook for running the CLI in a container or VM, or for reading its pid. |
| `pathToClaudeCodeExecutable` | Your own path to the binary. |
| `abortController` | Closes stdin, waits about 2 s, then kills. Terminal: the whole query is over. |
| `stderr`, `debugFile` | Without `stderr`, some startup failures are only "exited with code 1". |

Useful `Query` methods: `interrupt()`, `setModel()`, `setPermissionMode()`, `applyFlagSettings()` (effort mid-session), `setMcpServers()`, `mcpServerStatus()`, `supportedModels()`, `getContextUsage()`, `streamInput()`, `stopTask()`, `close()`.

`mcpServerStatus()` returns each server's `config` **with its headers in clear text** [live, 15]. Never forward it to a client or a log.

### Remote MCP servers

- Tools are named `mcp__<server>__<tool>`. Status is in `system/init.mcp_servers[]`: `connected`, `failed`, `needs-auth`, `pending`, `disabled`.
- Your headers go on every request (initialize, GET stream, tools/list, tools/call) [live, 14]. The SDK runs no OAuth flow; the host supplies the bearer token.
- A 401 gives `status:"failed"` and **the turn still succeeds without the tools** [live, 15]. Check init and decide yourself.
- An MCP `isError:true` result becomes a `tool_result` with `is_error:true`; the turn continues [live, 14].
- Tool search can defer MCP tool definitions; `alwaysLoad:true` prevents it. Connect timeout is `MCP_TIMEOUT` (30 s). Output is capped by `MAX_MCP_OUTPUT_TOKENS` (25,000) [doc: agent-sdk/mcp, env-vars].

## 2. Messages

`SDKMessage` is a union of 40 types [dts:6644]. The docs tell consumers to ignore unknown types, and that is needed: `command_lifecycle` and `system/session_title_changed` both arrived [live, mock] but are not in the public union.

### Mapping to normalized events

The names on the right are a proposal.

| SDK message | Normalized event | UI |
|---|---|---|
| `system/init` | `session.started` {session_id, model, tools, mcp_servers} | yes. **Sent again on every turn** in streaming mode |
| `system/status` (`requesting`, `compacting`) | `status` | optional |
| `stream_event` content_block_start, text | `text.started` | yes |
| `stream_event` text_delta | `text.delta` | yes |
| `stream_event` thinking_delta | `reasoning.delta` (skip empty text) | yes |
| `system/thinking_tokens` | `reasoning.progress` {estimated_tokens} | optional |
| `stream_event` content_block_start, tool_use | `tool.started` {id, name} | yes |
| `stream_event` input_json_delta | `tool.input.delta` | optional |
| `assistant`, text or thinking block | `text.completed` / `reasoning.completed` (authoritative) | yes |
| `assistant`, tool_use block | `tool.call` {id, name, input} | yes |
| `user`, tool_result block | `tool.result` {id, content, is_error} plus `tool_use_result` | yes |
| `canUseTool` callback | `approval.requested`, or `question.requested` for AskUserQuestion | yes |
| `system/permission_denied` | `approval.auto_denied` | yes |
| `system/api_retry` | `retry` {attempt, max_retries, retry_delay_ms, error} | yes |
| `system/compact_boundary` | `context.compacted` | yes |
| `system/model_refusal_fallback`, `assistant.supersedes` | `message.retracted` {uuids} | yes, remove shown text |
| `system/task_started`, `task_progress`, `task_updated`, `task_notification` | `subagent.started`, `.progress`, `.completed` | optional |
| `tool_progress` | `tool.progress` | optional |
| `result` | `turn.completed`, `turn.failed` or `turn.interrupted` | yes |
| `rate_limit_event`, `command_lifecycle`, hook and all others | telemetry or ignore | no |

Classify `result` in this order:

1. `terminal_reason` is `aborted_streaming` or `aborted_tools`: interrupted.
2. `is_error === true`: failed. **Do not use `subtype` alone.** API failures arrive as `subtype:"success", is_error:true` [live, 12 and 13].
3. Otherwise: completed.

If the stream ends or throws with no `result`: failed (crash), or cancelled if you aborted.

### Ordering [live]

Text turn (01):

```
system/init, system/status requesting,
stream_event message_start, content_block_start, content_block_delta xN,
assistant            <- full block arrives BEFORE its content_block_stop
stream_event content_block_stop, message_delta, message_stop,
result/success
```

- There is **one `assistant` message per content block**. Blocks of one API message share `message.id`.
- `assistant.message.stop_reason` was null and its `usage` was not final. Take both from `message_delta` or `result`.
- **Tools run while the model is still streaming.** The first tool's `tool_result` arrived before the second tool's block had finished (04). Key everything by `tool_use_id`, never by order.
- Parallel tools give one `user` message per result.
- `rate_limit_event` can appear anywhere, including between two deltas.
- Subagent messages carry a non-null `parent_tool_use_id` and are interleaved. With `forwardSubagentText` they came as whole messages, with no deltas (22).

### Samples (sanitized, trimmed)

```json
{"type":"system","subtype":"init","cwd":"/scratch/claude-work","session_id":"b9499831-...","tools":["mcp__shop__fail_always","mcp__shop__lookup_price"],"mcp_servers":[{"name":"shop","status":"connected","source":"dynamic"}],"model":"claude-haiku-5-5","permissionMode":"default","apiKeySource":"none","claude_code_version":"2.1.357","capabilities":["interrupt_receipt_v1","interrupt_cancel_queued_v1"],"uuid":"..."}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"..."}},"session_id":"...","parent_tool_use_id":null,"uuid":"..."}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"","estimated_tokens":50}},"parent_tool_use_id":null,"thinking_display":"updates"}
{"type":"system","subtype":"thinking_tokens","estimated_tokens":211,"estimated_tokens_delta":149,"session_id":"...","uuid":"..."}
{"type":"assistant","message":{"id":"msg_...","role":"assistant","model":"claude-haiku-5-5","content":[{"type":"tool_use","id":"toolu_01TL...","name":"Read","input":{"file_path":"/scratch/claude-work/note.txt"}}],"stop_reason":null},"parent_tool_use_id":null,"session_id":"...","uuid":"..."}
{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_01Mz...","type":"tool_result","content":"hi\nnote.txt","is_error":false}]},"parent_tool_use_id":null,"tool_use_result":{"stdout":"hi\nnote.txt","stderr":"","interrupted":false}}
{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":561,"error_status":529,"error":"overloaded"}
{"type":"system","subtype":"task_started","task_id":"ac73...","tool_use_id":"toolu_018f...","description":"Find magic word in note.txt","subagent_type":"reader","is_backgrounded":false}
{"type":"result","subtype":"success","is_error":false,"result":"...","stop_reason":"end_turn","terminal_reason":"completed","num_turns":1,"duration_ms":1760,"ttft_ms":1740,"total_cost_usd":0.0003021,"usage":{"input_tokens":2,"cache_creation_input_tokens":669,"cache_read_input_tokens":0,"output_tokens":79},"modelUsage":{"claude-haiku-5-5":{"inputTokens":1213,"outputTokens":94,"cacheCreationInputTokens":669,"costUSD":0.0003021}},"permission_denials":[],"session_id":"..."}
```

### Failure shapes

| Case | What arrives |
|---|---|
| Bad model (12) | Synthetic `assistant` text (`model:"<synthetic>"`), then `result` success + `is_error:true`, `api_error_status:404`, `terminal_reason:"api_error"`, then throw |
| Bad key (13) | Same shape with 401. No retries |
| Overloaded 529 (23, mock) | `system/api_retry` per attempt, then normal success |
| Rate limited 429, retries used up (mock) | `api_retry`, then synthetic assistant with `error:"rate_limit"`, result `is_error:true` |
| No credit (mock) | Assistant `error:"billing_error"`, result 400 |
| `maxTurns` reached (11) | `result/error_max_turns`, then throw |
| Resume of a missing session (20) | `result/error_during_execution`, `startup_failure_reason:"resume_target_not_found"`, no init, then throw |
| Interrupt (16) | `user` text "[Request interrupted by user]", `result/error_during_execution`, `terminal_reason:"aborted_streaming"`. Session continues |
| `abortController.abort()` (21) | **No result.** Throws "Claude Code process aborted by user" |
| Child SIGKILLed (mock) | **No result.** Throws "process terminated by signal SIGKILL" |

The synthetic assistant message holds the error as ordinary text. Filter on `model === "<synthetic>"` or `assistant.error`, or users will see the error as a model reply.

`assistant.error` values [dts:4543]: `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `verification_required`, `billing_error`, `rate_limit`, `overloaded`, `invalid_request`, `model_not_found`, `server_error`, `unknown`, `max_output_tokens`, `cloud_credential_error`. `terminal_reason` values are at [dts:11908].

### Usage and cost

- `result.usage` covers this turn's main loop only.
- `modelUsage` and `total_cost_usd` include helper calls and subagents, and are **cumulative**: across turns of one query, and across `resume` in a new process [live: 0.000137, then 0.00016028 after resume, then 0.00018522 after fork]. Bill the difference, never the sum.
- An interrupted turn reported `usage.output_tokens: 0` although text had streamed, while `total_cost_usd` still rose. Use the cost difference.
- The figures are client-side estimates from list prices (`costBasis:"list"`), not invoices.

## 3. Approvals and questions

`canUseTool(toolName, input, options) => Promise<PermissionResult>` [dts:259, 2975]:

```ts
{ behavior: 'allow', updatedInput?, updatedPermissions?, toolUseID?, decisionClassification? }
{ behavior: 'deny', message, interrupt?, toolUseID?, decisionClassification? }
```

`options` includes `signal`, `suggestions`, `blockedPath`, `decisionReason`, `title`, `displayName`, `description`, `toolUseID`, `agentID`, `requestId`, `mcpServer`. `title` was absent in the probes, so have your own fallback.

Evaluation order [doc: agent-sdk/permissions]: hooks, deny rules, ask rules, permission mode, allow rules, `canUseTool`. Reads inside `cwd` and read-only Bash never reach the callback. To see every call, use a PreToolUse hook.

Observed [live]:

- `{behavior:'allow'}` alone is enough (05).
- Deny sends `message` to the model as an error tool result; the model replies and the turn succeeds. `result.permission_denials` lists it (06).
- Deny with `interrupt:true` ends the turn with `terminal_reason:"aborted_tools"` (07).
- With no callback, the tool is denied and `system/permission_denied` is emitted (08).

Security: `suggestions` can contain rules with `destination:"localSettings"`, which are **written to disk**. Offer "always allow" only as `destination:"session"`, and build the update on the server. Do not echo what the browser sends.

The callback may wait indefinitely, holding a process of about 120 MB. For approvals that take hours, a PreToolUse hook can return `defer`; the turn ends with `terminal_reason:"tool_deferred"` and you resume later [doc: agent-sdk/user-input; UNVERIFIED here].

### AskUserQuestion

It comes through the same callback. If you restrict `tools`, list `AskUserQuestion` or the model cannot ask.

```json
{"questions":[{"question":"Do you prefer tea or coffee?","header":"Drink","options":[{"label":"Tea","description":"You prefer tea."},{"label":"Coffee","description":"You prefer coffee."}],"multiSelect":false}]}
```

Answer with the original input plus `answers`, keyed by the full question text (09):

```ts
return { behavior: 'allow', updatedInput: { ...input, answers: { 'Do you prefer tea or coffee?': 'Tea' } } };
```

Limits: 1-4 questions, 2-4 options each. Free text is allowed as an answer. Multi-select answers are an array or a comma-separated string [doc].

MCP elicitation is separate: `onElicitation`, declined by default.

## 4. Sessions

Location: `<config dir>/projects/<key>/<session_id>.jsonl`. The config dir is `CLAUDE_CONFIG_DIR` or `~/.claude`. The key is derived from `cwd`, or is `CLAUDE_CODE_PROJECT_DIR_NAME` if set.

- `resume: id` keeps the session id; adding `forkSession: true` gives a new one with the same history [live, 18 and 19].
- With `persistSession:false` there is no transcript, but a subagent run still left a small `<session>/subagents/*.meta.json` file under the config dir [live]. One more reason for a disposable config dir per tenant.
- `listSessions`, `getSessionMessages` and `deleteSession` work on local files.
- The JSONL line format is internal. Store it as opaque data.

Moving between hosts:

| Method | Result |
|---|---|
| `sessionStore`, new host, **same `cwd`** | works [mock] |
| `sessionStore`, new host, **different `cwd`** | fails: "No conversation found" [mock] |
| `sessionStore`, different `cwd`, same `CLAUDE_CODE_PROJECT_DIR_NAME` on both | works [mock] |
| Copy the JSONL to the same key path | documented [doc: agent-sdk/sessions], UNVERIFIED |

`SessionStore` [dts:8206] requires `append(key, entries)` and `load(key)`; `listSessions`, `listSessionSummaries`, `delete` and `listSubkeys` are optional. The key is `{projectKey, sessionId, subpath?}`.

- It is a mirror: local disk is written first. A write that fails repeatedly is dropped and reported as `system/mirror_error`. Alert on that.
- Make `append` idempotent on `entry.uuid`. The key has no tenant field, so add the tenant in your adapter.
- Resuming from a store builds a temporary config dir and copies credentials into it [doc: agent-sdk/session-storage].
- Files the agent edited are **not** part of the session. Persist the workspace separately.
- Check adapters with `runSessionStoreConformance` from `@anthropic-ai/claude-agent-sdk/testing`.

## 5. Auth, isolation, policy

### 5.1 Variables, and what was actually sent [mock]

| Provider | Variables | Seen on the wire |
|---|---|---|
| Anthropic API | `ANTHROPIC_API_KEY` | `x-api-key` |
| Gateway | `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS` (newline-separated) | `Authorization: Bearer`, plus the custom headers |
| Bedrock, API key | `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION`, `AWS_BEARER_TOKEN_BEDROCK`; optional `ANTHROPIC_BEDROCK_BASE_URL` | `Authorization: Bearer` on `/model/<id>/invoke-with-response-stream` |
| Bedrock, IAM | same, with `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, or `AWS_PROFILE` | SigV4 |
| Bedrock Mantle | `CLAUDE_CODE_USE_MANTLE=1`, `AWS_REGION`, `AWS_BEARER_TOKEN_BEDROCK`; optional `ANTHROPIC_BEDROCK_MANTLE_BASE_URL` | Bearer on `/v1/messages`, model `anthropic.<id>` |
| Vertex | `CLAUDE_CODE_USE_VERTEX=1`, `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`, Google ADC; optional `ANTHROPIC_VERTEX_BASE_URL` | `/projects/<p>/locations/<r>/publishers/anthropic/models/<id>:streamRawPredict`; ADC itself not tested |
| Foundry | `CLAUDE_CODE_USE_FOUNDRY=1`, `ANTHROPIC_FOUNDRY_RESOURCE` or `ANTHROPIC_FOUNDRY_BASE_URL`, then `ANTHROPIC_FOUNDRY_API_KEY` or `ANTHROPIC_FOUNDRY_AUTH_TOKEN` | `x-api-key`, or Bearer |
| Claude Platform on AWS | `CLAUDE_CODE_USE_ANTHROPIC_AWS`, `ANTHROPIC_AWS_API_KEY`, `ANTHROPIC_AWS_WORKSPACE_ID` | not tested [doc: claude-platform-on-aws] |

- An env key overrides a stored login [live, 13]. If both `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are set, **both headers are sent**. Set exactly one.
- An empty `CLAUDE_CONFIG_DIR` with no key gives "Not logged in" as an `is_error` result.
- On Bedrock the CLI first sent small requests to **other models** (Sonnet 5.6, Opus 5.6, Haiku 4.5), probably availability checks. A key scoped to one model may log denials. Pin the defaults with `ANTHROPIC_DEFAULT_OPUS_MODEL`, `_SONNET_MODEL`, `_HAIKU_MODEL`. Whether pinning stops the checks is UNVERIFIED.
- No real cloud provider was called.

### 5.2 What tool subprocesses can see [mock]

Bash runs with the CLI's environment. With dummy values set, `env` inside Bash printed:

| Variable | Default | `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` |
|---|---|---|
| `ANTHROPIC_API_KEY`, `AWS_BEARER_TOKEN_BEDROCK` | **visible** | removed |
| `ANTHROPIC_CUSTOM_HEADERS`, `DB_PASSWORD` | **visible** | removed |
| `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_MESSAGING_TOKEN` | **visible** | removed |
| `ANTHROPIC_BASE_URL`, `HOME`, `MY_TENANT_VAR` | visible | visible |

Scrubbing works by name and value shape, so a secret in a plainly named variable stays visible. It does not stop a command from reading files the process user can read. The stronger design keeps the real key out of the container: point `ANTHROPIC_BASE_URL` at a proxy that adds it [doc: agent-sdk/secure-deployment].

### 5.3 Isolation between tenants

Per tenant: container or VM, OS user, `cwd`, `HOME`, `CLAUDE_CONFIG_DIR`, credentials, egress allowlist. Never share a config dir: it holds transcripts, credentials and settings. `/tmp` also holds per-session files and sockets (`/tmp/cc-socks`, `/tmp/claude-<uid>`) [mock, Linux], so do not share `/tmp` either.

### 5.4 claude.ai subscription login

Not allowed for a third-party product without prior approval. The docs say: "Anthropic does not allow third party developers to offer claude.ai login or rate limits" (https://code.claude.com/docs/en/agent-sdk/overview). Use API keys or a cloud provider. The legal page adds that developers may not route requests through users' plan credentials, or collect or store those credentials (https://code.claude.com/docs/en/legal-and-compliance).

### 5.5 Open legal question: who pays

Two official pages point in different directions:

- The SDK overview says the Commercial Terms cover using the SDK to power products for your own customers.
- The legal page's section on offering Claude Code in products says customers may not pay for, resell or intermediate Claude usage for end users; each end user must bring their own key, plan or cloud credential. It also requires the binary to be unmodified, with no authentication method removed or restricted.

The SDK ships and runs that same binary. Whether the second section applies to an SDK product where **you** hold the API key is not stated. **Ask Anthropic in writing before launch.** Bring-your-own-key satisfies both readings. This is a reading of the docs, not legal advice.

Naming: "Claude Agent" and "Powered by Claude" are allowed; do not brand the product as "Claude Code" [doc: agent-sdk/overview].

## 6. Process model and packaging

- Each `query()` spawns one native `claude` process and speaks newline-delimited JSON over stdio. It needs no separate Node. Your side needs Node 18.14+.
- The SDK is about 6.5 MB. The binary comes from per-platform optional dependencies: `@anthropic-ai/claude-agent-sdk-{linux-x64,linux-arm64,linux-x64-musl,linux-arm64-musl,darwin-*,win32-*}`, about 317-351 MB each on Linux. `npm ci --omit=optional` breaks it. In multi-stage builds, install for the target platform and libc.
- Peer dependencies: `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod` 4.

Measured with the mock API and a trivial prompt. These are floors: memory grows with the transcript and tool output, and child processes are extra.

| | macOS arm64 | Linux arm64 (`node:22-slim`, Docker Desktop) |
|---|---|---|
| Spawn to `system/init`, one session | 1.6-2.0 s | 2.7-4.3 s warm, 11 s first run |
| Same, 6 started at once | 2.1-3.5 s | not measured |
| RSS per process | 111-125 MB | 115-126 MB |
| `startup()`, then first message to init | 1.8-4.4 s ahead of time, then 19-173 ms | not measured |

The Linux start times include reading a 350 MB binary through a macOS bind mount, so a real image should be faster (UNVERIFIED). Live turns on macOS reached init in 1.0-3.8 s.

- Pre-warm with `startup({options})`, which returns a `WarmQuery` good for one query with those options. `prewarm()` (alpha) takes per-session options later.
- Sizing guidance is 1 GiB RAM, 5 GiB disk and 1 CPU per agent [doc: agent-sdk/hosting]. Agents per host = (RAM minus overhead) / your per-session ceiling. Load-test with real tools.
- Close idle processes and resume on the next message. There is no built-in idle timeout.

Linux containers: Ubuntu 20.04+, Debian 10+ or Alpine 3.19+; `bash` or `zsh` must be present (Alpine has neither by default). Confirmed on `node:22-slim`: it runs as root and as non-root with a read-only app mount and no internet route, given writable `HOME`, config dir and `/tmp`. The sandbox needs `apt install bubblewrap socat`, and inside Docker usually extra privileges for user namespaces (UNVERIFIED).

Licence: the package is "All rights reserved" and governed by Anthropic's legal agreements, not open source. Do not vendor or republish the binary; let your users' or your own build install it from npm. Whether you may ship container images containing it to customers falls under section 5.5: ask.

## 7. Models and effort

From `supportedModels()` [live]. The list depends on account and provider, so call it at runtime instead of hard-coding.

| Alias | Resolves to | Effort levels |
|---|---|---|
| `default`, `opus` | `claude-opus-5-6` | low to max (all five) |
| `fable` | `claude-fable-5-2` | all five |
| `sonnet` | `claude-sonnet-5-6` | all five |
| `haiku` | `claude-haiku-5-5` | all five |
| | `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7` | all five |
| | `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-fable-5-1`, `claude-fable-5` | all five |
| | `claude-opus-4-6` | low, medium, high, max |
| | `claude-haiku-4-5-20251001` | none |

- `claude-sonnet-4-6` is documented with low, medium, high, max but was not in this account's list. `best`, `opusplan`, `sonnet[1m]` and `opus[1m]` are also documented aliases [doc: model-config].
- Aliases move between releases and differ by provider: on Bedrock `haiku` resolved to `us.anthropic.claude-haiku-4-5-20251001-v1:0` [mock]. **Route on full ids.**
- Default effort is `medium` on Opus 5.5+, Sonnet 5.5+, Fable 5.2 and Haiku 5.5; `xhigh` on Opus 4.7; `high` on the rest [doc: model-config]. The env var `CLAUDE_CODE_EFFORT_LEVEL` beats the `effort` option, so do not let it leak in.
- Opus 5.6 needs 30-day data retention. Under zero data retention use Opus 5.5.

## 8. Gotchas for servers

1. **End-user text can read server files.** With default settings a prompt containing `@/abs/path` put that file's contents, from outside `cwd`, into the model request with no permission prompt. `/usage` ran as a command and never reached the model. `verbatimPrompts:true` stopped both [mock].
2. **`subtype:"success"` can be a failure.** Check `is_error`.
3. **The iterator throws after an error result** in single-prompt mode. If you have already seen a `result`, swallow the throw or you will report the failure twice.
4. **Abort and crash give no `result`.** Synthesize the terminal event. Prefer `interrupt()` for a Stop button: it returned in 4 ms and the session kept working, with context.
5. **No watchdog.** With a silent upstream, a turn sat for 229 s without a message until the process was killed [mock]. `API_TIMEOUT_MS` and `CLAUDE_CODE_MAX_RETRIES` (default 10) limit parts of this; keep your own idle and total limits.
6. **`env` replaces, and omitting it leaks.** Also strip `CLAUDECODE` and `CLAUDE_CODE_*` if your server is itself started from Claude Code.
7. **`allowedTools` is not an allowlist.** It skips approval. Use `tools` to restrict.
8. **`permissionMode` omitted may mean `auto`.** Always set it.
9. **`settings` and `sandbox` show up in `ps`** unless `settingsDelivery:'initialize'`.
10. **An extra model call names the session.** A sentence-length first prompt made 2 title requests on top of the 1 real call; that explains `modelUsage` exceeding `usage`. Any one of `title`, `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` cut it to 1. `verbatimPrompts` did not [mock, controlled].
11. **A failed MCP server does not fail the turn**, and `mcpServerStatus()` exposes headers.
12. **Costs are cumulative**, including across resume.
13. **Partial and complete messages overlap.** Render deltas, then replace with the `assistant` block. Match on `message.id` plus block index; do not append both.
14. **Messages can be retracted** after display (`model_refusal_fallback`, `supersedes`) [dts]. UNVERIFIED live.
15. **`system/init` repeats** each turn in streaming mode. It is not a new session.
16. **`settingSources: []` is not a sandbox.** Built-in skills, agents and commands are still listed, and organization-managed settings still apply.
17. **Pin the exact version.** Patch releases may include breaking changes, and undocumented fields appear on the wire.

## 9. Not verified

- Any real call to Bedrock, Vertex, Foundry or Claude Platform on AWS.
- Compaction, refusal fallback, `maxBudgetUsd` cut-off, `defer`, elicitation and rewind.
- Linux x64, Alpine/musl, and the bubblewrap sandbox inside a container.
- Memory in long sessions, and more than 6 concurrent sessions.
- The `SessionStore` was tested only with the in-memory store.
- Legal reading in section 5.5.
